// What has to hold before this writes a number on an order:
//   - every refunded minor unit lands somewhere exactly once, or is reported;
//   - no order is told more was refunded than it was worth;
//   - the same refund list, in any order or with a repeat, plans the same numbers,
//     so a replayed webhook writes nothing new;
//   - a refund that names an order goes to that order, not to a share.
//
// Which case holds the delivery cap: "places the delivery the buyer paid on a shipped order". It is
// the one that fails when the capacity goes back to the goods total alone - measured by reverting
// that line - because `byOrder(plan)` is what states the figure the order's column takes. The other
// cases here are about the split, not about the cap.

import { planRefundAllocation } from "../../apps/order-service/src/utils/refund-allocation";

// `settledMinor` is the money the record can prove arrived. It defaults to what the
// record holds so a fixture that does not mention it describes a covered record; a
// fixture that reserves more than it settled has to say so.
const order = (
  id: string,
  totalMinor: number,
  refundedMinor = 0,
  day = 1,
  settledMinor = refundedMinor,
  // What the buyer paid for delivery on this order. Zero is an order placed before delivery was
  // priced, which is the shape every case here had before the cap learned about the charge.
  shippingFeeMinor = 0
) => ({
  id,
  totalMinor,
  shippingFeeMinor,
  refundedMinor,
  settledMinor,
  createdAt: new Date(Date.UTC(2026, 0, day)),
});

const refund = (id: string, amountMinor: number, orderId?: string | null) => ({
  id,
  amountMinor,
  orderId: orderId ?? null,
});

const byOrder = (plan: ReturnType<typeof planRefundAllocation>) =>
  Object.fromEntries(plan.allocations.map((a) => [a.orderId, a.targetMinor]));

describe("planRefundAllocation", () => {
  it("splits a refund that names no order in proportion to what the orders were worth", () => {
    const plan = planRefundAllocation(
      [order("a", 3000, 0, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 1000)]
    );
    expect(byOrder(plan)).toEqual({ a: 600, b: 400 });
    expect(plan.allocatedMinor).toBe(1000);
    expect(plan.unallocatedMinor).toBe(0);
  });

  it("puts the remainder on the last order by creation so the sum is exact", () => {
    const plan = planRefundAllocation(
      [order("a", 1000, 0, 1), order("b", 1000, 0, 2), order("c", 1000, 0, 3)],
      [refund("re_1", 1000)]
    );
    expect(byOrder(plan)).toEqual({ a: 333, b: 333, c: 334 });
    expect(plan.allocatedMinor).toBe(1000);
  });

  it("gives a named refund to the order it names", () => {
    const plan = planRefundAllocation(
      [order("a", 3000, 0, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 500, "b")]
    );
    expect(byOrder(plan)).toEqual({ a: 0, b: 500 });
    expect(plan.allocations.find((x) => x.orderId === "b")?.refundIds).toEqual(["re_1"]);
  });

  it("spills only the part of a named refund that does not fit", () => {
    // b is worth 2000: 2000 of the 2500 fits, and the other 500 spills to a.
    const plan = planRefundAllocation(
      [order("a", 3000, 0, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 2500, "b")]
    );
    expect(byOrder(plan)).toEqual({ a: 500, b: 2000 });
    expect(plan.allocatedMinor).toBe(2500);
  });

  it("never takes an order past its own total, and reports what fitted nowhere", () => {
    const plan = planRefundAllocation(
      [order("a", 1000, 900, 1), order("b", 500, 500, 2)],
      [refund("re_1", 2000)]
    );
    // a has 100 left below its total and b has none, so 100 of the 2000 can be
    // placed; the record already holds the other 1400 and the last 500 fits
    // nowhere at all.
    expect(byOrder(plan)).toEqual({ a: 1000, b: 500 });
    expect(plan.allocatedMinor).toBe(100);
    expect(plan.unallocatedMinor).toBe(500);
  });

  it("never lowers what a decision already recorded, and adds only the difference", () => {
    // a already recorded 400 from a decision whose refund Stripe still reports as
    // pending, so 600 of the charge's 1000 is what the plan may add, split by the
    // room each order has left. Nothing is lowered and nothing is added twice.
    const plan = planRefundAllocation(
      [order("a", 3000, 400, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 1000)]
    );
    expect(byOrder(plan)).toEqual({ a: 760, b: 240 });
    expect(plan.allocations.find((x) => x.orderId === "a")?.addedMinor).toBe(360);
    expect(plan.allocations.every((a) => a.targetMinor >= a.alreadyMinor)).toBe(true);
  });

  it("adds only what the charge says the record is still missing", () => {
    // The record holds 900 of the charge's 1000, so 100 is added, not 1000.
    const plan = planRefundAllocation(
      [order("a", 3000, 900, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 1000)]
    );
    expect(byOrder(plan)).toEqual({ a: 960, b: 40 });
    expect(plan.allocations.find((x) => x.orderId === "a")?.addedMinor).toBe(60);
    expect(plan.allocatedMinor).toBe(100);
  });

  it("plans identically when the refund list arrives reordered or with a repeat", () => {
    const orders = [order("a", 3000, 0, 1), order("b", 2000, 0, 2)];
    const forwards = planRefundAllocation(orders, [
      refund("re_1", 400),
      refund("re_2", 600, "a"),
    ]);
    const backwards = planRefundAllocation(orders, [
      refund("re_2", 600, "a"),
      refund("re_1", 400),
    ]);
    const repeated = planRefundAllocation(orders, [
      refund("re_1", 400),
      refund("re_2", 600, "a"),
      refund("re_1", 400),
    ]);
    expect(byOrder(backwards)).toEqual(byOrder(forwards));
    expect(byOrder(repeated)).toEqual(byOrder(forwards));
    expect(repeated.allocatedMinor).toBe(forwards.allocatedMinor);
  });

  it("writes nothing new when the same event is planned again after its own writes", () => {
    const orders = [order("a", 3000, 0, 1), order("b", 2000, 0, 2)];
    const refunds = [refund("re_1", 1000)];
    const first = planRefundAllocation(orders, refunds);
    const recorded = first.allocations.map((a) => order(a.orderId, a.orderId === "a" ? 3000 : 2000, a.targetMinor, a.orderId === "a" ? 1 : 2));
    const second = planRefundAllocation(recorded, refunds);
    expect(second.allocations.map((a) => a.addedMinor)).toEqual([0, 0]);
    expect(byOrder(second)).toEqual(byOrder(first));
  });

  it("ignores a zero-amount refund instead of shifting the split", () => {
    const plan = planRefundAllocation(
      [order("a", 3000, 0, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 1000), refund("re_0", 0)]
    );
    expect(byOrder(plan)).toEqual({ a: 600, b: 400 });
    expect(plan.allocatedMinor).toBe(1000);
  });

  it("places every unit of a fully refunded payment", () => {
    // The real payload: one 5000 charge, fully refunded across three refunds.
    const plan = planRefundAllocation(
      [order("a", 3000, 0, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 1000), refund("re_2", 700), refund("re_3", 3300)]
    );
    expect(plan.allocatedMinor).toBe(5000);
    expect(plan.unallocatedMinor).toBe(0);
    expect(byOrder(plan)).toEqual({ a: 3000, b: 2000 });
  });

  it("leaves money that names no order unallocated when every order is at its total", () => {
    // Both orders already record everything they were worth. Splitting the pool
    // by their totals would report money placed that no order could take, and the
    // unnamed refund would vanish with the orders looking fully accounted for.
    const plan = planRefundAllocation(
      [order("a", 10000, 10000, 1), order("b", 20000, 20000, 2)],
      [refund("re_1", 5000)]
    );
    expect(plan.allocations.map((a) => a.addedMinor)).toEqual([0, 0]);
    expect(plan.allocatedMinor).toBe(0);
    expect(plan.unallocatedMinor).toBe(5000);
  });

  it("adds nothing when the record already exceeds the charge", () => {
    // The two orders record 290.00 against a charge that returned 50.00, so no
    // new money may be added; the pool is reported instead of placed.
    const plan = planRefundAllocation(
      [order("a", 10000, 9000, 1), order("b", 20000, 20000, 2)],
      [refund("re_1", 5000)]
    );
    expect(byOrder(plan)).toEqual({ a: 9000, b: 20000 });
    expect(plan.allocations.map((a) => a.addedMinor)).toEqual([0, 0]);
    expect(plan.allocatedMinor).toBe(0);
    expect(plan.unallocatedMinor).toBe(5000);
  });

  it("adds only the new money when a second refund arrives", () => {
    // The ratchet: the first event places 50.00 across the two orders, and the
    // second event's list is the first 50.00 plus another 50.00. Only the 50.00
    // the record does not already hold may be added, so the record ends at the
    // charge's 100.00 and not at 150.00.
    const orders = [order("o1", 10000, 0, 1), order("o2", 20000, 5000, 2)];
    const first = planRefundAllocation(orders, [refund("re_1", 10000)]);
    const afterFirst = orders.map((o) => ({
      ...o,
      refundedMinor: first.allocations.find((a) => a.orderId === o.id)!.targetMinor,
    }));
    const second = planRefundAllocation(afterFirst, [refund("re_1", 10000), refund("re_2", 5000)]);

    const recorded = second.allocations.reduce(
      (sum, a) => sum + Math.max(a.alreadyMinor, a.plannedMinor),
      0
    );
    expect(recorded).toBe(15000);
    expect(second.allocatedMinor).toBe(5000);
  });

  it("never lets a plan record more than the charge says moved", () => {
    // o2 is already at its total, o1 has room, and the charge returned 800.00 in
    // two unnamed refunds. Splitting 800 across both would write 400 on o1 and
    // silently drop 400 on o2, leaving the orders recording more than the charge.
    const plan = planRefundAllocation(
      [order("o1", 50000, 0, 1), order("o2", 50000, 50000, 2)],
      [refund("re_1", 50000), refund("re_2", 30000)]
    );

    const recorded = plan.allocations.reduce(
      (sum, a) => sum + Math.max(a.alreadyMinor, a.plannedMinor),
      0
    );
    expect(recorded).toBe(80000);
    expect(plan.allocations[0].targetMinor).toBe(30000);
    expect(plan.allocations[1].targetMinor).toBe(50000);
    expect(plan.unallocatedMinor).toBe(0);
  });

  it("holds a pool that only a reservation covers, and prices one that settled money covers", () => {
    // Same numbers, two records: 300.00 charged, 300.00 returned unnamed, and the two
    // orders hold 300.00 between them. On the left none of it is settled - the record
    // is a decision's plan to pay, so the 300.00 on it explains nothing and the pool is
    // held. On the right the same 300.00 arrived, so the pool is covered and reported
    // unallocated as before.
    const reserved = planRefundAllocation(
      [order("a", 10000, 10000, 1, 0), order("b", 20000, 20000, 2, 0)],
      [refund("re_1", 30000)]
    );
    expect(reserved.allocations.map((a) => a.addedMinor)).toEqual([0, 0]);
    expect(reserved.unallocatedMinor).toBe(30000);

    const settled = planRefundAllocation(
      [order("a", 10000, 10000, 1, 10000), order("b", 20000, 20000, 2, 20000)],
      [refund("re_1", 30000)]
    );
    expect(settled.allocations.map((a) => a.addedMinor)).toEqual([0, 0]);
    expect(settled.unallocatedMinor).toBe(0);
  });

  it("places the new money and holds the reserved remainder", () => {
    // o1 holds 40.00 against a 100.00 charge and has settled none of it. The charge
    // returned 50.00, so 10.00 of it is money the record does not hold and it goes on
    // o1; the other 40.00 is only on the reservation, so it is held and not reported
    // as covered.
    const plan = planRefundAllocation(
      [order("o1", 10000, 4000, 1, 0)],
      [refund("re_1", 5000)]
    );
    expect(plan.allocations.map((a) => a.addedMinor)).toEqual([1000]);
    expect(plan.allocations.map((a) => a.targetMinor)).toEqual([5000]);
    expect(plan.unallocatedMinor).toBe(4000);
  });

  it("only reports money unallocated when the record already covers the charge", () => {
    // Once the pool is capped at what the charge says moved and the record does not
    // already hold, the pool always fits the room the record left. So unplaced money
    // and a record that is SHORT of the charge cannot happen together: the only
    // situation that reports unallocated money is a record that is ahead of it. That
    // is why the two situations get different sentences. The one exception is a record
    // that holds the money without having settled it: that money covers nothing, so the
    // pool is held even while the record is short of the charge.
    const fixtures: [ReturnType<typeof order>[], ReturnType<typeof refund>[]][] = [
      [[order("a", 10000, 10000, 1), order("b", 20000, 20000, 2)], [refund("re_1", 5000)]],
      [[order("a", 10000, 9000, 1), order("b", 20000, 20000, 2)], [refund("re_1", 5000)]],
      [[order("a", 10000, 0, 1), order("b", 20000, 20000, 2)], [refund("re_1", 25000)]],
      [[order("a", 10000, 8000, 1), order("b", 20000, 0, 2)], [refund("re_1", 15000)]],
    ];
    for (const [orders, refunds] of fixtures) {
      const plan = planRefundAllocation(orders, refunds);
      const recorded = orders.reduce((sum, o) => sum + o.refundedMinor, 0);
      const moved = refunds.reduce((sum, r) => sum + r.amountMinor, 0);
      if (plan.unallocatedMinor > 0) expect(recorded).toBeGreaterThanOrEqual(moved);
      // And the record never comes out above the charge by placing pool money.
      const planned = plan.allocations.reduce(
        (sum, a) => sum + Math.max(a.alreadyMinor, a.plannedMinor),
        0
      );
      expect(planned).toBeLessThanOrEqual(Math.max(moved, recorded));
    }
  });

  it("plans the same numbers whatever order the orders arrive in", () => {
    // The pool is split in creation order and the remainder lands on the newest
    // order, so the plan cannot depend on the order the database returned the rows
    // in. Two orders created at the same instant tie-break on id, which is stable
    // even when creation times are lost.
    const a = order("o1", 5000, 0, 1);
    const b = order("o2", 7000, 0, 2);
    const c = order("o3", 3000, 0, 3);
    const refunds = [refund("re_1", 4000), refund("re_2", 2000)];
    const forward = planRefundAllocation([a, b, c], refunds);
    const shuffled = planRefundAllocation([c, a, b], refunds);
    const reversed = planRefundAllocation([c, b, a], refunds);

    expect(byOrder(shuffled)).toEqual(byOrder(forward));
    expect(byOrder(reversed)).toEqual(byOrder(forward));
    expect(shuffled.unallocatedMinor).toBe(forward.unallocatedMinor);
  });

  it("handles an order with no total without dividing by zero", () => {
    const plan = planRefundAllocation([order("a", 0, 0, 1), order("b", 1000, 0, 2)], [refund("re_1", 1000)]);
    expect(byOrder(plan)).toEqual({ a: 0, b: 1000 });
  });

  it("reports nothing allocated when no order has a total to place against", () => {
    const plan = planRefundAllocation([order("a", 0, 0, 1)], [refund("re_1", 500)]);
    expect(plan.allocatedMinor).toBe(0);
    expect(plan.unallocatedMinor).toBe(500);
  });
  it("places the delivery the buyer paid on a shipped order, so a full refund of it is not short", () => {
    // The buyer is charged goods PLUS delivery (payment.ts mints the intent at goods + shipping), so
    // the money a refund can place is both. Capping the order at its goods total left the delivery
    // figure with nowhere to land: the plan reported it unallocated, orders.ts marked the payment
    // unattributed, and a case held over a refund that had been placed perfectly well. The figure is
    // the shippingFeeMinor copied onto the order at checkout - never the zone's price today.
    const plan = planRefundAllocation(
      [order("o1", 25_000, 0, 1, 0, 5_000)],
      [refund("re_1", 30_000, "o1")]
    );
    // The whole charge is placed, so nothing reads as unattributed...
    expect(plan.allocatedMinor).toBe(30_000);
    expect(plan.unallocatedMinor).toBe(0);
    // ...and the figure the order's own column takes stops at the goods. The delivery was never the
    // shop's money: `netRevenueOf`, `sellerEarningMinorOf` and `reversalEntryFor` all price from this
    // column, so recording the delivery there would debit a seller for postage the platform pays.
    expect(byOrder(plan)).toEqual({ o1: 25_000 });
    expect(plan.allocations[0].plannedMinor).toBe(30_000);
  });

  it("still caps an order placed before delivery was priced at its goods total", () => {
    // Null shipping is zero, not a missing fact: an order that never carried a delivery charge can
    // only ever place what it was sold for, and the difference stays reported rather than invented.
    const plan = planRefundAllocation([order("o1", 25_000, 0, 1)], [refund("re_1", 30_000, "o1")]);
    expect(byOrder(plan)).toEqual({ o1: 25_000 });
    expect(plan.unallocatedMinor).toBe(5_000);
  });
});

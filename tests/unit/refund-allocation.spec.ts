// What has to hold before this writes a number on an order:
//   - every refunded minor unit lands somewhere exactly once, or is reported;
//   - no order is told more was refunded than it was worth;
//   - the same refund list, in any order or with a repeat, plans the same numbers,
//     so a replayed webhook writes nothing new;
//   - a refund that names an order goes to that order, not to a share.

import { planRefundAllocation } from "../../apps/order-service/src/utils/refund-allocation";

const order = (id: string, totalMinor: number, refundedMinor = 0, day = 1) => ({
  id,
  totalMinor,
  refundedMinor,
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
    // 1500 is what the two orders were worth together; the other 500 fits nowhere.
    expect(byOrder(plan)).toEqual({ a: 1000, b: 500 });
    expect(plan.allocatedMinor).toBe(1500);
    expect(plan.unallocatedMinor).toBe(500);
  });

  it("never lowers what a decision already recorded, and adds only the difference", () => {
    // a already recorded 400 from a decision whose refund Stripe still reports as
    // pending. The plan's own figure for a is 600, so it moves up to 600, not to
    // 400 and not to 1000.
    const plan = planRefundAllocation(
      [order("a", 3000, 400, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 1000)]
    );
    expect(byOrder(plan)).toEqual({ a: 600, b: 400 });
    expect(plan.allocations.find((x) => x.orderId === "a")?.addedMinor).toBe(200);
    expect(plan.allocations.every((a) => a.targetMinor >= a.alreadyMinor)).toBe(true);
  });

  it("keeps a recorded figure that is ahead of the plan", () => {
    const plan = planRefundAllocation(
      [order("a", 3000, 900, 1), order("b", 2000, 0, 2)],
      [refund("re_1", 1000)]
    );
    expect(byOrder(plan)).toEqual({ a: 900, b: 400 });
    expect(plan.allocations.find((x) => x.orderId === "a")?.addedMinor).toBe(0);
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

  it("places unnamed money only in the room an order has left below its record", () => {
    const plan = planRefundAllocation(
      [order("a", 10000, 9000, 1), order("b", 20000, 20000, 2)],
      [refund("re_1", 5000)]
    );
    expect(byOrder(plan)).toEqual({ a: 10000, b: 20000 });
    expect(plan.allocatedMinor).toBe(1000);
    expect(plan.unallocatedMinor).toBe(4000);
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
});

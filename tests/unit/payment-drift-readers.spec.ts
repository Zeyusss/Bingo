// A reader that asks the order row for a drift is asking a copy. The fact is about the payment, and
// these two functions are the whole of how a reader asks the payment instead: one query for the
// uncleared drifts, one fold onto the rows already read, so `netRevenueOf` and the pricing helpers
// keep taking the shape they take.
import { readPaymentDrifts, withPaymentDrift } from "@packages/utils/payment-drift";

const stampedAt = new Date("2026-12-14T09:00:00.000Z");

describe("reading the drifts a payment carries", () => {
  it("asks only for the uncleared ones, keyed by the payment and dated when they were stamped", async () => {
    const findMany = jest.fn(async () => [
      { paymentIntentId: "pi_1", stampedAt },
      { paymentIntentId: "pi_2", stampedAt: new Date("2026-12-14T10:00:00.000Z") },
    ]);

    const drifts = await readPaymentDrifts({ payment_drifts: { findMany } });

    // A cleared drift is a person's answer, so the query itself has to exclude it: filtering after
    // the read would let a cleared row reach a reader that then has to remember to check.
    // The two-arm form, not a null literal: on this connector `{ clearedAt: null }` matches only a
    // document that HAS an explicit null, so a drift the webhook stamped (no field at all) would be
    // invisible to a single-arm query. The other arm matches only the never-written one, so neither
    // is redundant.
    expect(findMany).toHaveBeenCalledWith({
      where: { OR: [{ clearedAt: null }, { clearedAt: { isSet: false } }] },
      select: { paymentIntentId: true, stampedAt: true },
    });
    expect(drifts.get("pi_1")).toEqual(stampedAt);
    expect(drifts.size).toBe(2);
  });

  it("returns the rows untouched when nothing is drifted", () => {
    const orders = [{ id: "o1", paymentIntentId: "pi_1", refundUnattributedAt: null }];
    const folded = withPaymentDrift(orders, new Map());
    // The same array, not a copy: the common case is no drift at all, and a reader should not pay
    // for a map it does not need.
    expect(folded).toBe(orders);
  });

  it("marks an order whose payment carries an uncleared drift, and leaves every other row alone", () => {
    const orders = [
      { id: "o1", paymentIntentId: "pi_drifted", refundUnattributedAt: null },
      { id: "o2", paymentIntentId: "pi_clean", refundUnattributedAt: null },
      { id: "o3", paymentIntentId: null, refundUnattributedAt: null },
      // An order that carries its own stamp keeps it, whatever its payment says: asking the
      // payment must never clear a mark.
      { id: "o4", paymentIntentId: "pi_clean", refundUnattributedAt: new Date("2026-12-01T00:00:00Z") },
    ];

    const folded = withPaymentDrift(orders, new Map([["pi_drifted", stampedAt]]));

    expect(folded[0].refundUnattributedAt).toEqual(stampedAt);
    expect(folded[1].refundUnattributedAt).toBeNull();
    expect(folded[2].refundUnattributedAt).toBeNull();
    expect(folded[3].refundUnattributedAt).toEqual(new Date("2026-12-01T00:00:00Z"));
    // The input is not mutated: a caller that keeps reading `orders` sees what the database said.
    expect(orders[0].refundUnattributedAt).toBeNull();
  });
});

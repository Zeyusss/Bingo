// The commission a settled order was charged, restated when the rate moved.
//
// The rule this file pins has four parts, and each one is a way the money goes wrong if it is
// missed:
//   - the fee recorded at the mint is never overwritten, so the correction is measured FROM it;
//   - an unchanged rate writes nothing, which is only true because the target reproduces the split
//     the charge used - a per-order recomputation would move a piastre nobody decided, on every
//     sync of every order, forever;
//   - a second rate change measures from the first correction, not from the mint again, or two
//     rises of a point each would bill three;
//   - the movement is keyed per order AND per rate, so a replayed settlement is one row and a new
//     rate is a new row.
import {
  feeRateVersionOf,
  feeRestatementKeyOf,
  planFeeRestatement,
} from "@packages/utils/fee-restatement";
import { splitSessionFee } from "@packages/utils/platform-fee";

const ONE_ORDER = [{ id: "order-1", total: 1000, discountAmount: 0 }];

const plan = (args: Partial<Parameters<typeof planFeeRestatement>[0]> = {}) =>
  planFeeRestatement({
    orderId: "order-1",
    rate: 0.1,
    siblings: ONE_ORDER,
    recordedFeeMinor: 10000,
    movedMinor: 0,
    ...args,
  });

describe("a commission restated against the rate in force", () => {
  it("is a debit of the difference when the rate rose", () => {
    // 1,000 EGP at 10% was 100.00; at 15% it is 150.00, so the platform is 50.00 short.
    const result = plan({ rate: 0.15 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.targetMinor).toBe(15000);
    expect(result.deltaMinor).toBe(5000);
  });

  it("is a credit of the difference when the rate fell", () => {
    const result = plan({ rate: 0.05 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.targetMinor).toBe(5000);
    expect(result.deltaMinor).toBe(-5000);
  });

  it("writes nothing when the rate has not moved", () => {
    // The whole reason the target is computed from the payment's orders and not from this one:
    // at an unchanged rate the target IS the recorded fee, so a sync that runs on every
    // transition has nothing to write.
    const result = plan();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.targetMinor).toBe(10000);
    expect(result.deltaMinor).toBe(0);
  });

  it("measures a second change from the first correction, not from the mint", () => {
    // 10% -> 15% wrote a 50.00 debit. Now the rate goes to 20%: the fee should be 200.00, the
    // recorded fee is still 100.00, and 50.00 has already been taken. The rest is 50.00.
    // Measured from the mint again it would be 100.00, and the seller would have paid 250.00 of
    // commission on an order charged at 20%.
    const result = plan({ rate: 0.2, movedMinor: 5000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.targetMinor).toBe(20000);
    expect(result.deltaMinor).toBe(5000);
  });

  it("does not re-take a correction that a fall in the rate already gave back", () => {
    // 10% -> 5% credited 50.00, so the fee stands at 50.00. Back to 10%: the fee should be 100.00
    // and 50.00 is the distance, not 100.00.
    const result = plan({ rate: 0.1, movedMinor: -5000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deltaMinor).toBe(5000);
  });
});

describe("the cap the charge applies", () => {
  it("writes nothing for a deep coupon at an unchanged rate", () => {
    // The measurement the review made: 1,000 of goods, a 950 coupon, 15 of delivery, 10%. The
    // charge prices the fee on the pre-coupon 1,950 and then caps it at the 65 the buyer was
    // charged, so it records 65.00. The restatement has to reproduce the cap - without it the
    // target is 195.00 against a recorded 65.00, and an UNCHANGED rate writes a 130.00 commission
    // debit nobody decided, memo'd as a rate rise that did not happen.
    const result = planFeeRestatement({
      orderId: "order-1",
      rate: 0.1,
      siblings: [{ id: "order-1", total: 50, discountAmount: 950, shippingFeeMinor: 1500 }],
      recordedFeeMinor: 6500,
      movedMinor: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sessionFeeMinor).toBe(6500);
    expect(result.targetMinor).toBe(6500);
    expect(result.deltaMinor).toBe(0);
  });

  it("charges no commission on money the buyer never paid, even when the rate moved", () => {
    // The cap binds at both rates here (10% of 1,950 is 195, 15% is 292.50, and the buyer paid 65
    // either way), so the capped target is the same and there is nothing to correct. A rate change
    // cannot charge commission on money the buyer never paid.
    const result = planFeeRestatement({
      orderId: "order-1",
      rate: 0.15,
      siblings: [{ id: "order-1", total: 50, discountAmount: 950, shippingFeeMinor: 1500 }],
      recordedFeeMinor: 6500,
      movedMinor: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deltaMinor).toBe(0);
  });

  it("splits a capped session fee across the orders and sums to the cap", () => {
    // The cap is the payment's, not one order's, and the split runs on the capped figure - so the
    // shares sum to what the buyer was charged and never to the uncapped fee.
    const session = [
      { id: "order-a", total: 50, discountAmount: 950, shippingFeeMinor: 1000 },
      { id: "order-b", total: 20, discountAmount: 0, shippingFeeMinor: 500 },
    ];
    const deltas = session.map((row) => {
      const result = planFeeRestatement({
        orderId: row.id,
        rate: 0.1,
        siblings: session,
        // What the mint wrote for each row: the capped session fee of 75.00 split by weight.
        recordedFeeMinor: splitSessionFee(session, 8500, 1020).find((share) => share.id === row.id)!
          .feeMinor,
        movedMinor: 0,
      });
      if (!result.ok) throw new Error(result.detail);
      return result.deltaMinor;
    });
    expect(deltas).toEqual([0, 0]);
  });
});

describe("a payment that carries more than one order", () => {
  // The mint charges one fee per intent and splits it by pre-coupon weight, the last row taking
  // what rounding left. These fixtures are that split, so "unchanged rate" is a real comparison
  // against the rows a live mint would have written.
  const session = [
    { id: "order-a", total: 300, discountAmount: 0 },
    { id: "order-b", total: 700, discountAmount: 0 },
  ];
  const mintedShares = splitSessionFee(session, 10000, 1000);
  const mintedFor = (id: string) => mintedShares.find((share) => share.id === id)!.feeMinor;

  it("writes nothing for either order at an unchanged rate", () => {
    for (const row of session) {
      const result = planFeeRestatement({
        orderId: row.id,
        rate: 0.1,
        siblings: session,
        recordedFeeMinor: mintedFor(row.id),
        movedMinor: 0,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.deltaMinor).toBe(0);
    }
  });

  it("splits a rate rise across the orders so the corrections sum to the session's difference", () => {
    const deltas = session.map((row) => {
      const result = planFeeRestatement({
        orderId: row.id,
        rate: 0.15,
        siblings: session,
        recordedFeeMinor: mintedFor(row.id),
        movedMinor: 0,
      });
      if (!result.ok) throw new Error(result.detail);
      return result.deltaMinor;
    });
    // 1,000 EGP at 15% is 150.00 against the 100.00 charged: 50.00 across the two orders.
    expect(deltas.reduce((sum, value) => sum + value, 0)).toBe(5000);
  });

  it("refuses to guess when a sibling cannot say what it was worth", () => {
    // The denominator is every order's pre-coupon value. One that cannot answer makes every share
    // in the payment unreadable, and a share computed from the rest would move the seller's money
    // by an amount no rate change explains.
    const result = planFeeRestatement({
      orderId: "order-a",
      rate: 0.15,
      siblings: [
        { id: "order-a", total: 300, discountAmount: 0 },
        { id: "order-b", total: null, discountAmount: 0 },
      ],
      recordedFeeMinor: 3000,
      movedMinor: 0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("share-unknown");
    expect(result.detail).toContain("order-b");
  });

  it("refuses when the payment does not carry the order at all", () => {
    const result = planFeeRestatement({
      orderId: "order-z",
      rate: 0.15,
      siblings: session,
      recordedFeeMinor: 1000,
      movedMinor: 0,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("share-unknown");
  });
});

describe("the movement's identity", () => {
  it("is one row per order and per rate", () => {
    expect(feeRestatementKeyOf("order-1", 0.1)).toBe("order:order-1:fee_restated:1000bp");
    expect(feeRestatementKeyOf("order-2", 0.1)).not.toBe(feeRestatementKeyOf("order-1", 0.1));
    expect(feeRestatementKeyOf("order-1", 0.15)).not.toBe(feeRestatementKeyOf("order-1", 0.1));
    expect(feeRestatementKeyOf("order-1", 0.1)).toBe(feeRestatementKeyOf("order-1", 0.1));
  });

  it("refuses a rate the platform would never charge", () => {
    // 10 typed where 0.10 was meant. Keyed, it would be a correction computed against a rate no
    // admin can set, so it is refused before it becomes a movement.
    expect(() => feeRateVersionOf(10)).toThrow(/not a platform fee rate/);
    expect(() => feeRateVersionOf(-0.1)).toThrow(/not a platform fee rate/);
    expect(() => feeRateVersionOf(Number.NaN)).toThrow(/not a platform fee rate/);
  });
});

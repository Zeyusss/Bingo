// What an order records about its refund. The case decision caps itself at the
// order total minus refundedMinor, so a path that writes the status without the
// amount lets a later decision pay the buyer the whole order again.
// the module now also holds the one writer of refundedMinor, which needs the
// client; this spec only reads the pure helpers
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: { $transaction: jest.fn() } }));

import { orderTotalMinor, refundRecord } from "../../apps/order-service/src/utils/order-refund-record";

describe("orderTotalMinor", () => {
  it.each([
    [120, 120_00],
    [80.5, 80_50],
    [0.29, 29],
    [null, 0],
    [undefined, 0],
  ])("reads %p as %p minor units", (total, expected) => {
    expect(orderTotalMinor(total as any)).toBe(expected);
  });

  it("rounds rather than truncating a total with a third decimal", () => {
    // A total that came out of a percentage discount can carry one. Truncating
    // would leave a piastre the buyer is owed out of the cap.
    expect(orderTotalMinor(10.005)).toBe(1001);
  });
});

describe("refundRecord", () => {
  it("records a settled refund with its amount", () => {
    expect(refundRecord(true, 120)).toEqual({ refundStatus: "refunded", refundedMinor: 120_00 });
  });

  it("records a refund the provider accepted but has not settled as pending, with its amount", () => {
    // The amount is committed either way: the reconciliation job will finish it,
    // and a case must not decide it again on top.
    expect(refundRecord(false, 120)).toEqual({ refundStatus: "pending", refundedMinor: 120_00 });
  });
});

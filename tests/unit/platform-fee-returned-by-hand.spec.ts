// The commission on a refunded order: returned by the platform, or by the provider.
//
// The figure is the same either way - a refunded order prices its commission on what the buyer
// kept, which is nothing on a full refund and its share on a part one, because the seller gives
// back only their net share - so the number cannot say which rail gave the commission up. The
// hand payout writes a marker when it closes a refund, and this reads it: without that, the
// commission on a refunded order cannot be told apart from one nobody recorded, and the two
// readings point in opposite directions about the seller's money.
//
// These cases pin both halves: the marker is what changes the answer, and the money does not
// move because of it.
import { orderMoneyOf } from "@packages/utils/order-money";

const recorded = new Date("2026-12-08T00:00:00Z");

const order = (extra: Record<string, unknown> = {}) => ({
  total: 500,
  paymentMethod: "card",
  platformFeeMinor: 5000,
  platformFeeRecordedAt: recorded,
  refundedMinor: null,
  refundStatus: null,
  refundSettledMinor: null,
  refundUnattributedAt: null,
  ...extra,
});

describe("the fee on a fully refunded card order", () => {
  it("is a zero that says the provider returned it when no hand payout closed the refund", () => {
    const money = orderMoneyOf(order({ refundedMinor: 50000, refundStatus: "refunded" }));

    expect(money.platformFee).toBe(0);
    expect(money.sellerEarning).toBe(0);
    expect(money.feeReturnedByHand).toBe(false);
  });

  it("is the same zero, and says the platform returned it, when a hand payout closed it", () => {
    const money = orderMoneyOf(
      order({ refundedMinor: 50000, refundStatus: "refunded", platformFeeKeptAt: recorded }),
    );

    // The money is untouched by the marker: the refund returns the commission on both rails.
    expect(money.platformFee).toBe(0);
    expect(money.sellerEarning).toBe(0);
    // What the marker adds is which rail returned it.
    expect(money.feeReturnedByHand).toBe(true);
  });

  it("prices a part refund the same on either rail, because the marker moves no figure", () => {
    // 200.00 of a 500.00 order went back and 300.00 stayed: the commission follows the kept share
    // - 50.00 x 300/500 = 30.00 - whether a provider reversed its part or a person paid it out.
    // This is the case the full refund cannot make: there kept is zero and every rule agrees.
    const byProvider = orderMoneyOf(order({ refundedMinor: 20000, refundStatus: "refunded" }));
    const byHand = orderMoneyOf(
      order({ refundedMinor: 20000, refundStatus: "refunded", platformFeeKeptAt: recorded }),
    );

    expect(byProvider.platformFee).toBe(30);
    expect(byHand.platformFee).toBe(30);
    expect(byProvider.sellerEarning).toBe(270);
    expect(byHand.sellerEarning).toBe(270);
    // The rail is the only thing that differs.
    expect(byProvider.feeReturnedByHand).toBe(false);
    expect(byHand.feeReturnedByHand).toBe(true);
  });

  it("says the provider returned it on an order that has not been refunded at all", () => {
    const money = orderMoneyOf(order());

    expect(money.platformFee).toBe(50);
    expect(money.feeReturnedByHand).toBe(false);
  });
});

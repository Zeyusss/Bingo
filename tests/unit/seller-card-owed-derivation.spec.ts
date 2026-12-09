// What the seller's order page says is still owed on a refund that was never sent.
//
// The figure is the cap the queue recorded, less the money that has already gone
// back, and it is the same `refundStillOwedMinor` the payments page and the admin
// settle route use. The raw column alone is a cap frozen at queue time, so it can
// promise a seller an amount the order never charged - the case below is a cap
// larger than the sale, which the derivation clamps to what the buyer actually
// paid and the raw column does not.
//
// The second case is the reason the clamp is not visible on most rows: whenever
// money has gone back, the card is in the "partly refunded" arm above and prints
// the refunded figure with no owed line at all. That ordering is row 1271's; this
// only records that the stale figure does not survive beside it.
import { orderPaymentSummary } from "../../apps/seller-ui/src/shared/utils/order-payment-summary";

describe("the seller's owed figure on an unsent refund", () => {
  it("is what the order still owes, not a cap larger than the order", () => {
    const summary = orderPaymentSummary(
      {
        status: "Paid",
        total: 300,
        refundStatus: "pending",
        refundOwedMinor: 50000,
      },
      false,
    );
    expect(summary.owed).toBe(300);
    expect(summary.statusText).toBe("Paid, refund requested");
  });

  it("is the cap itself when the order is bigger than the cap", () => {
    const summary = orderPaymentSummary(
      {
        status: "Paid",
        total: 300,
        refundStatus: "pending",
        refundOwedMinor: 20000,
      },
      false,
    );
    expect(summary.owed).toBe(200);
  });

  it("does not print a stale owed figure beside money that already went back", () => {
    const summary = orderPaymentSummary(
      {
        status: "Paid",
        total: 300,
        refundStatus: "pending",
        refundOwedMinor: 30000,
        refundSettledMinor: 10000,
      },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.refunded).toBe(100);
    expect(summary.statusText).toBe("Paid, partly refunded");
  });

  it("keeps the words, not a number, on a row that records no cap", () => {
    const summary = orderPaymentSummary(
      { status: "Cancelled", total: 300, refundStatus: "pending" },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.statusText).toBe("Cancelled, refund pending");
  });
});

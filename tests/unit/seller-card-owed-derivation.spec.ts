// What the seller's order page says is still owed on a refund that was never sent.
//
// The figure is the cap the queue recorded, less the money that has already gone
// back, and it is the same `refundStillOwedMinor` the payments page and the admin
// settle route use. The raw column alone is a cap frozen at queue time, so it can
// promise a seller an amount the order never charged - the case below is a cap
// larger than the sale, which the derivation clamps to what the buyer actually
// paid and the raw column does not.
//
// The second case used to be the reason the clamp is not visible on most rows:
// whenever money had gone back, the card took the "partly refunded" arm and printed
// the refunded figure with no owed line at all, and this file called the remaining
// cap "stale". It is not stale - `refundStillOwedMinor` subtracts the money that
// went back, so 200 of a 300 cap is what is still to be sent - and that arm now
// prints it (row 1271). The case below pins the figure.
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

  it("prints what is left of the cap beside money that already went back", () => {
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
    expect(summary.owed).toBe(200);
    expect(summary.refunded).toBe(100);
    expect(summary.statusText).toBe("Paid, partly refunded, another refund requested");
    expect(summary.tone).toBe("attention");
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

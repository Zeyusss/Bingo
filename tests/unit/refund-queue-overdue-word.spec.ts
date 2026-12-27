// The refund queue's row for a decided case whose hand payout nobody recorded.
//
// The stamp the sweep writes is only useful if the row says it, and the row has to say the
// right thing: a payment the bank has taken back refuses the payout through
// `handPayoutBlocked`, and on that row the answer is the dispute, not "waiting for you to
// pay this". One overdue badge on every stamped row would tell an admin to do the wrong
// thing, which is why this case pins both words rather than the new one alone.
import { refundReason } from "../../apps/admin-ui/src/utils/refund-queue";

const OVERDUE =
  "This case was decided over a day ago and its payout is not fully recorded. Open the case to record it, or reopen it if the money cannot be settled there.";

const base = {
  id: "66f1a2b3c4d5e6f708091234",
  orderNumber: "ORD-1044",
  status: "Cancelled",
  total: 500,
  paymentMethod: "card",
  refundStatus: "manual_pending",
  settleThroughCase: true,
  canSettle: false,
  refundAttempts: 0,
  handPayoutBlocked: null as string | null,
};

describe("a row the sweep has stamped overdue", () => {
  it("says the payout is overdue, and names the exit", () => {
    const reason = refundReason({ ...base, handPayoutOverdueAt: "2026-12-19T06:00:00.000Z" });
    expect(reason).toBe(OVERDUE);
    // The exit, in the sentence itself: the settle control is on this row, and a case whose
    // reservation is gone has to be reopened before anything can be recorded.
    expect(reason).toMatch(/reopen/);
  });

  it("says the case will never be decided on its own when the sweep gave up on it", () => {
    // The case has no money held and no pass will decide it, so the work is a person opening
    // it. The sentence names which refusal it was, because "cancelled" and "the order is gone"
    // send a reader to two different places.
    const cancelled = refundReason({ ...base, freezeRefusedReason: "order_cancelled" });
    expect(cancelled).toMatch(/cancelled/);
    expect(cancelled).toMatch(/nothing will decide this case on its own/);
    expect(cancelled).toMatch(/Open the case and decide it/);
    // `order_missing` is not rendered here at all: a case with no order row has no row in this
    // queue, so the sentence for it would be a claim the screen cannot keep. It falls through to
    // the ordinary arms rather than borrowing the cancelled one.
    const gone = refundReason({ ...base, freezeRefusedReason: "order_missing" });
    expect(gone).not.toMatch(/could not hold this order's money/);
    // The ordering the comment argues is pinned here rather than left to a comment: a row the bank
    // has taken back says the dispute, not "the sweep could not hold this order's money".
    const dispute = "The bank took this payment back, so nothing can be paid by hand.";
    expect(refundReason({ ...base, freezeRefusedReason: "order_cancelled", handPayoutBlocked: dispute })).toBe(dispute);
  });

  it("still says the dispute when the bank has taken the payment back", () => {
    const dispute = "The bank took this payment back, so nothing can be paid by hand.";
    const reason = refundReason({
      ...base,
      handPayoutOverdueAt: "2026-12-19T06:00:00.000Z",
      handPayoutBlocked: dispute,
    });
    expect(reason).toBe(dispute);
    expect(reason).not.toBe(OVERDUE);
  });

  it("says the payout is not FULLY recorded on a row where part of it was", () => {
    // The state the old words were false in: a hand payout was recorded for part of the case, the
    // stamp stands because the rest is not, and the sentence must not claim that nothing was
    // recorded. The arm above this one refuses on the settled figure, so this row reaches here.
    const reason = refundReason({
      ...base,
      handPayoutOverdueAt: "2026-12-19T06:00:00.000Z",
      refundedMinor: 50000,
      refundSettledMinor: 20000,
    });
    // Deliberately NOT pinned to the exact sentence: this case's job is the claim, not the
    // wording, so it stays green through a reword that keeps the claim true and reds only if the
    // sentence starts asserting that nothing was recorded.
    expect(reason).not.toMatch(/no payout has been recorded/i);
    expect(reason).toMatch(/not fully recorded/i);
  });

  it("says nothing about a clock on a row inside its day", () => {
    const reason = refundReason({ ...base, handPayoutOverdueAt: null });
    expect(reason).not.toBe(OVERDUE);
    expect(reason).not.toMatch(/over a day ago/);
  });
});

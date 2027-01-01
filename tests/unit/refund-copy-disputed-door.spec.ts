// What the two audiences read when a chargeback has the payment.
//
// The door is shut at three layers on the server and the panel no longer offers the control, but the
// sentence is what a buyer and an operator act on. It used to say there was "no refund from us to wait
// for", which describes a refund that might come later; the fact is that none can be issued while the
// dispute is open, and the difference matters to a buyer deciding whether to keep waiting.
import {
  BUYER_DISPUTED_OPEN_SENTENCE,
  CHARGEBACK_LOST_LINE,
  REFUND_DISPUTED_SENTENCE,
} from "../../packages/utils/refund-copy";

describe("a payment under an open chargeback", () => {
  it("tells the buyer a refund cannot be issued while the dispute is open", () => {
    expect(BUYER_DISPUTED_OPEN_SENTENCE).toBe(
      "A refund cannot be issued on this payment while the chargeback is open with your bank.",
    );
    // And it no longer invites the buyer to wait for something that will not come.
    expect(BUYER_DISPUTED_OPEN_SENTENCE).not.toContain("wait for");
  });

  it("tells the operator the same thing in their own words", () => {
    expect(REFUND_DISPUTED_SENTENCE).toBe(
      "No refund can be issued on this payment while the bank's chargeback is open.",
    );
    expect(REFUND_DISPUTED_SENTENCE).not.toContain("wait for");
  });

  it("keeps the loss a different sentence, because the bank has already decided", () => {
    // A loss is not "still with your bank": the money went back. The two are printed from different
    // columns and must not collapse into one line.
    expect(CHARGEBACK_LOST_LINE).toContain("your bank has taken this payment back");
    expect(CHARGEBACK_LOST_LINE).not.toBe(BUYER_DISPUTED_OPEN_SENTENCE);
  });
});

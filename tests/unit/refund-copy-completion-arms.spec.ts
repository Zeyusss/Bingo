// The refund sentence follows the fact the caller holds, not the state's name.
//
// #1745 fixed one sentence for every refunded arm: "the refund is being processed", which is
// true wherever the page cannot see an end state and false where the record holds one - a settled
// figure at the order's total, or a refund event that said the whole order was refunded. On those
// rows the record knows the money came back, and the processing sentence understated it.
//
// So `refundLineFor` takes the fact as an argument, defaults to "not known" (understating rather
// than overclaiming), and every arm that holds the fact passes it. This spec pins one case per
// arm, because the failure it fixes was a fact the code held and the copy did not.
import {
  refundLineFor,
  refundedAmountUnrecordedSentence,
  refundedCardSentence,
  refundedSettledSentence,
  refundLabelFor,
} from "../../packages/utils/refund-copy";
import { refundViewOf } from "../../apps/user-ui/src/shared/refund-status";
import { buyerRefundCopy } from "../../apps/order-service/src/utils/buyer-refund-copy";

const order = (extra: Record<string, unknown> = {}) => ({
  id: "o1",
  paymentMethod: "Credit Card",
  status: "Cancelled",
  total: 500,
  refundStatus: "refunded",
  ...extra,
});

describe("the refunded sentence follows the fact, not the state", () => {
  it("arm 1: a settled figure at the order's total gets the completion sentence and its label", () => {
    // No status column: the settled figure alone is what puts this row in the settled arm
    // (with the column also saying "refunded" the row reaches the same words through the status
    // arm, which is the other half of this branch).
    const view = refundViewOf(order({ refundStatus: null, refundSettledMinor: 50000 }));
    // The throw is the narrowing: RefundView is a union, and toBe() does not narrow it for the
    // compiler.
    if (view.kind !== "settled") throw new Error(`expected a settled view, got ${view.kind}`);
    expect(view.label).toBe(refundLabelFor("refunded"));
    expect(view.line).toBe(refundedSettledSentence());
    expect(view.line).not.toBe(refundedCardSentence());
  });

  it("arm 2: the column alone keeps the record's label and says only what the record can size", () => {
    // Label and sentence answer different questions. The label is the column's word - the provider
    // paid it out - and stays "Refund issued". The sentence is a claim about money, and with no
    // figure on the order it can say neither that the refund is complete nor that it is still
    // being processed, because the column beside it says it was issued.
    const view = refundViewOf(order());
    if (view.kind !== "status") throw new Error(`expected a status view, got ${view.kind}`);
    expect(view.label).toBe(refundLabelFor("refunded"));
    expect(view.line).toBe(refundedAmountUnrecordedSentence());
    expect(view.line).not.toBe(refundedCardSentence());
    expect(view.line).not.toBe(refundedSettledSentence());
  });

  it("arm 3: a settled cash refund keeps the cash line and promises no statement window", () => {
    const line = refundLineFor("refunded", "cash", { moneyBack: true });
    expect(line).toBe(refundLineFor("refunded", "cash"));
    expect(line).not.toMatch(/business days/);
  });

  it("arm 4: the default is 'not known', so a caller that has not checked understates", () => {
    // The direction is deliberate: a forgotten call site tells the buyer to wait, which is a
    // buyer waiting longer than they had to. The other default would tell them their money was
    // back when it was not.
    expect(refundLineFor("refunded")).toBe(refundedCardSentence());
    expect(refundLineFor("refunded", "card")).toBe(refundedCardSentence());
  });

  it("arm 5: the settle notification says the same thing as the page, from the same words", () => {
    const settled = buyerRefundCopy.refunded({ orderId: "o1", orderNumber: "ORD-1042", moneyBack: true });
    expect(settled.message).toContain(refundedSettledSentence());
    const unproven = buyerRefundCopy.refunded({ orderId: "o1", orderNumber: "ORD-1042" });
    expect(unproven.message).toContain(refundedCardSentence());
    expect(settled.title).not.toBe(unproven.title);
  });

  it("arm 6: an agreed amount keeps its distinction on both sentences", () => {
    expect(refundedSettledSentence("agreed")).not.toBe(refundedSettledSentence());
    expect(refundedSettledSentence("agreed")).toContain("amount you agreed");
    const settled = buyerRefundCopy.refunded({
      orderId: "o1",
      orderNumber: "ORD-1042",
      scope: "agreed",
      moneyBack: true,
    });
    expect(settled.message).toContain(refundedSettledSentence("agreed"));
  });
});

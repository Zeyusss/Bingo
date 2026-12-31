// A chargeback and a queued refund on the same order is the one shape where both
// screens point at the other: the refund queue asks a person to pay by hand, and
// the bank has already taken the money back. This is the rule that stops it, from
// one definition shared by the two routes that record a hand payout.
import {
  handPayoutBlockedByDispute,
  lostChargebackCloseable,
} from "@packages/utils/reconciliation-chargeback";
import {
  DISPUTE_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
} from "@packages/utils/reconciliation-reason";

describe("handPayoutBlockedByDispute", () => {
  it("blocks a row whose payment is in an open chargeback dispute, and names it", () => {
    const block = handPayoutBlockedByDispute({
      needsReconciliationAt: new Date(),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });
    expect(block.blocked).toBe(true);
    if (!block.blocked) throw new Error("unreachable");
    expect(block.lost).toBe(false);
    expect(block.message).toMatch(/chargeback dispute/);
    // The refusal says what to do next rather than only that it refused.
    // Asserted as the facts a person needs rather than as the sentence. The loss is recorded on the
    // reconciliation queue, and the figure that control asks for is what the bank took; a win still
    // says the refund is owed again and can be settled then, and says the row is cleared by the win
    // itself, so nobody goes looking for a place to record one. A `toBe` on the whole sentence would
    // make the next improvement a literal to update without reading what it says.
    expect(block.message).toMatch(/reconciliation queue/);
    expect(block.message).toMatch(/what the bank took/);
    // And what that recording does, because a person who reads it as a step before the refund goes
    // looking for the refund afterwards, on the screen where paying it again is the risk.
    expect(block.message).toMatch(/closes this row and cancels the refund/);
    expect(block.message).toMatch(/owed again/);
    expect(block.message).toMatch(/clears this row itself/);
    expect(block.message).toMatch(/nothing has to be recorded/);
  });

  it("does not tell a cancelled order it is waiting for its payment", () => {
    // The refusal's own reason said a non-Paid stamped order was "still waiting for its payment" and
    // was completed by the clear action. A cancelled order is not waiting for anything: the action
    // was right and the reason was wrong, on the screen a person reads to decide what to do.
    const check = lostChargebackCloseable({
      status: "Cancelled",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      reconciliationKind: "dispute",
      // A live queue row: the stamp is what makes it one, and row 4312's predicates ask for it.
      needsReconciliationAt: new Date(),
    });
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.reason).not.toMatch(/waiting for its payment/);
    // And it does not name the clear action either: that action's claim completes a stamped order
    // from the writer's statuses, and a cancelled order is in neither of them, so naming it here is
    // the same circle one layer down - the sentence would send a person to a refusal.
    expect(check.reason).not.toMatch(/the clear action completes it/);
    // What it says instead is the money fact this row is missing. The fixture names no payment, and a
    // loss is what the bank took out of a payment: without one there is nothing for this to record.
    // The row that does name one is closable, which is the case beside this one.
    expect(check.reason).toMatch(/names no payment/);
  });

  it("still names the clear action where the claim takes the status", () => {
    // The other side of that branch: the sentence is not withdrawn from the rows the action works
    // on. A pending_payment order is one the claim completes, so the clear action stays the answer.
    const check = lostChargebackCloseable({
      status: "pending_payment",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      reconciliationKind: "dispute",
      // A live queue row: the stamp is what makes it one, and row 4312's predicates ask for it.
      needsReconciliationAt: new Date(),
    });
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.reason).toMatch(/the clear action completes it/);
    expect(check.reason).toMatch(/what the payment provider shows/);
    expect(check.reason).not.toMatch(/needs a person/);
  });

  it("does not send a cancelled order to the clear action that refuses it", () => {
    // The close refuses anything that is not Paid, and a cancelled order under a dispute is the
    // shape this was found on: the sentence named the reconciliation queue's close, that screen
    // withheld the control, and the person was sent in a circle. The clear action was named in its
    // place and that was the second circle: its claim completes a stamped order from the writer's
    // statuses, and a cancelled order is in neither, so it refuses this row too. What is true of it
    // is that nothing here closes it and a person has to decide it.
    const block = handPayoutBlockedByDispute({
      needsReconciliationAt: new Date(),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      status: "Cancelled",
    });
    expect(block.blocked).toBe(true);
    if (!block.blocked) throw new Error("unreachable");
    expect(block.message).toMatch(/does not record a loss/);
    expect(block.message).toMatch(/clear action does not take it either/);
    expect(block.message).toMatch(/needs a person/);
    expect(block.message).not.toMatch(/the clear action there closes the row/);
    expect(block.message).not.toMatch(/Record what the bank took/);
  });

  it("still sends a pending_payment order to the clear action, which is what takes it", () => {
    // The other arm of the same branch, pinned so the flip above cannot become a withdrawal: a
    // stamped status the claim completes keeps the clear-action sentence.
    const block = handPayoutBlockedByDispute({
      needsReconciliationAt: new Date(),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      status: "pending_payment",
    });
    expect(block.blocked).toBe(true);
    if (!block.blocked) throw new Error("unreachable");
    expect(block.message).toMatch(/the clear action there closes the row/);
    expect(block.message).toMatch(/does not record a loss/);
    expect(block.message).not.toMatch(/needs a person/);
  });

  it("blocks a row whose chargeback loss is already recorded, because the buyer has the money", () => {
    const block = handPayoutBlockedByDispute({
      chargebackLostAt: new Date(),
      chargebackLostMinor: 80_000,
    });
    expect(block.blocked).toBe(true);
    if (!block.blocked) throw new Error("unreachable");
    expect(block.lost).toBe(true);
    expect(block.message).toMatch(/already has the money/);
    expect(block.message).toMatch(/twice/);
  });

  it("treats the amount alone as a recorded loss, so a half-written row still blocks", () => {
    expect(handPayoutBlockedByDispute({ chargebackLostMinor: 1 }).blocked).toBe(true);
  });

  it("does not block on a stamp written for another reason", () => {
    // A paid-without-stock stamp is a different decision with a different way out;
    // blocking the payout on it would strand a refund the buyer is owed.
    const block = handPayoutBlockedByDispute({
      needsReconciliationAt: new Date(),
      reconciliationReason: LOST_CLAIM_RECONCILIATION_REASON,
    });
    expect(block.blocked).toBe(false);
  });

  it("does not block an ordinary queued refund", () => {
    expect(handPayoutBlockedByDispute({}).blocked).toBe(false);
    expect(handPayoutBlockedByDispute({ needsReconciliationAt: null, chargebackLostMinor: 0 }).blocked).toBe(false);
  });
});

describe("lostChargebackCloseable", () => {
  const { lostChargebackCloseable } = require("@packages/utils/reconciliation-chargeback");
  const paidStamped = () => ({
    status: "Paid",
    refundedMinor: 0,
    refundStatus: null,
    needsReconciliationAt: new Date(),
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  });

  it("closes a paid stamped row with no refund on it", () => {
    expect(lostChargebackCloseable(paidStamped())).toEqual({ ok: true });
  });

  it("marks a pending refund as needing the provider rather than refusing it", () => {
    // The order says a refund is in the refund path; whether the money is still moving
    // is at the provider, and the two answers need opposite things. A flat refusal here
    // is the sentence nobody could act on.
    const check = lostChargebackCloseable({ ...paidStamped(), refundStatus: "pending" });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.needsProviderCheck).toBe(true);
    expect(check.reason).toContain("payment provider");
  });

  // The row this was found on: a cancelled order whose payment the bank took back. Both controls
  // refused it - the close on the status, the clear action on its own status list - so the stamp
  // stayed for good and the queue could never shrink by it. What the close asks is a question about
  // money, so the row answers it with the payment rather than with its status.
  const cancelledStamped = () => ({
    status: "Cancelled",
    refundedMinor: 0,
    refundStatus: null,
    needsReconciliationAt: new Date(),
    reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    paymentIntentId: "pi_stub_cancelled",
  });

  it("closes a cancelled row whose payment the bank took back, because the money moved", () => {
    expect(lostChargebackCloseable(cancelledStamped())).toEqual({ ok: true });
  });

  it("still asks the provider on a cancelled row whose refund is queued", () => {
    // The arm this pins: the close's provider question is the work a cancelled row with a queued
    // refund needs - ask, and cancel the queued refund only when nothing is live - and the status
    // check used to return before the refund status was ever read, so the arm could never fire here.
    const check = lostChargebackCloseable({ ...cancelledStamped(), refundStatus: "pending" });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.needsProviderCheck).toBe(true);
  });

  it("still refuses a cancelled row that names no payment", () => {
    // The precondition said in money terms: a loss is what the bank took out of a payment, and a row
    // that names none has no money for this to record - whatever its status says.
    const check = lostChargebackCloseable({ ...cancelledStamped(), paymentIntentId: null });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.reason).toContain("names no payment");
  });

  it("still refuses a status the clear action takes, so the close is never the way around it", () => {
    const check = lostChargebackCloseable({
      ...cancelledStamped(),
      status: "pending_payment",
    });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.reason).toContain("the clear action completes it");
  });

  it("offers the beside-refund write on a settled refund whose loss is not recorded", () => {
    // The shape is a state, not a status word: a stamp, a dispute named on the order, and no figure
    // written for it. The dispute handler skips a refunded order's wallet sync, so the roll-up finds no
    // debit for the id it named and leaves the column alone - nothing writes this figure today.
    const check = lostChargebackCloseable({
      ...cancelledStamped(),
      refundStatus: "refunded",
      refundedMinor: 90000,
      chargebackDisputeId: "dp_stub_settled",
    });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.besideRefund).toBe(true);
    expect(check.needsProviderCheck).toBeUndefined();
    // The three facts a person needs before pressing: what is written, what is left alone, what is not sent.
    expect(check.reason).toContain("beside the refund");
    expect(check.reason).toContain("leaves the refund, the refunded figure and the settled marker exactly as they are");
    expect(check.reason).toContain("Nothing is sent from here");
  });

  it("refuses the beside-refund write when the loss is already on the row", () => {
    const check = lostChargebackCloseable({
      ...cancelledStamped(),
      refundStatus: "refunded",
      refundedMinor: 90000,
      chargebackDisputeId: "dp_stub_settled",
      chargebackLostMinor: 50000,
    });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.besideRefund).toBeUndefined();
    expect(check.reason).toContain("so is the bank's loss");
  });

  it("still refuses a settled refund that names no dispute, because there is no stated figure", () => {
    const check = lostChargebackCloseable({
      ...cancelledStamped(),
      refundStatus: "refunded",
      refundedMinor: 90000,
    });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.besideRefund).toBeUndefined();
    expect(check.needsProviderCheck).toBeUndefined();
    expect(check.reason).toContain("names no dispute");
  });

  it("still refuses a refund that really moved, with no provider question", () => {
    const check = lostChargebackCloseable({
      ...paidStamped(),
      refundStatus: "refunded",
      refundedMinor: 10000,
    });

    expect(check.ok).toBe(false);
    if (check.ok) throw new Error("unreachable");
    expect(check.needsProviderCheck).toBeUndefined();
    // The sentence moved with the arm: a recorded refund is no longer the end of the row. With no
    // dispute named there is no provider figure to write beside it, and that is what it says now.
    expect(check.reason).toContain("names no dispute");
  });
});

describe("the queue sentence on a row that is not Paid", () => {
  const { chargebackCloseQueueSentence } = require("@packages/utils/chargeback-close-copy");
  const figures = { promisedMinor: 50000, lossMinor: 50000, notSentMinor: 0 };

  it("says what the press does to an order that was already finished", () => {
    // The sentence used to say only that recording the loss "closes it", which on a cancelled order
    // left a person guessing what they had just done to an order that was already finished. What the
    // press writes is a fact about money, and it leaves the order alone.
    const said = chargebackCloseQueueSentence(figures, { orderStatus: "Cancelled" });
    expect(said).toContain("The order stays Cancelled");
    expect(said).toContain("its stock and its refunded figure are left as they are");
    expect(said).toContain("records what the bank took");
  });

  it("says nothing of the kind on a paid row, where the close completes what the order promised", () => {
    const said = chargebackCloseQueueSentence(figures, { orderStatus: "Paid" });
    expect(said).not.toContain("The order stays");
  });

  it("keeps the sentence it had when the caller has no status to give", () => {
    expect(chargebackCloseQueueSentence(figures)).not.toContain("The order stays");
  });
});

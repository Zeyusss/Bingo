// One act, one word: the four places that describe a lost-chargeback close which cancels a
// queued refund.
//
// The act is one decision with two outcomes. On a row whose refund is still pending the
// close asks the provider and, when nothing is live there, ends the refund; on every other
// row it records the loss and moves nothing. Four things describe it and each is asserted
// here, because three of them agreeing is still a screen that contradicts itself: the
// control's label, the sentence under it, the refusal reason the screen prints verbatim,
// and the receipt the operator sees after the close.
//
// Every case fails if its change is reverted, and the last two fail if the two paths are
// given one sentence again.
import {
  chargebackCloseLabel,
  chargebackCloseNote,
  chargebackCloseReceipt,
  lostChargebackCloseable,
} from "@packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";

const pendingRow = {
  status: "paid",
  refundStatus: "pending",
  refundedMinor: 0,
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  // A live queue row: the stamp is what makes it one, and row 4312's predicates ask for it.
  needsReconciliationAt: new Date(),
};

describe("the receipt when the bank's figure and the shop's loss differ", () => {
  it("names both figures and says who carries the difference", () => {
    // The bank took 340.00; the ledger's debit is capped at the 306.00 the shop had earned, so
    // the order records 306.00. A receipt that named only one of them left a person reading a
    // figure that was nowhere on the books.
    const receipt = chargebackCloseReceipt({
      lost: "306.00 EGP",
      total: "340.00 EGP",
      bankTook: "340.00 EGP",
      platformCarried: "34.00 EGP",
    });

    expect(receipt).toContain("the bank took 340.00 EGP of the 340.00 EGP it charged");
    expect(receipt).toContain("306.00 EGP of it is recorded as the shop's loss");
    expect(receipt).toContain("The platform carries the other 34.00 EGP");
    // And it still says what happened to the order, which is the half that must not be lost.
    expect(receipt).toContain("it is no longer in the reconciliation queue");
  });

  it("keeps the one-figure sentence when the two are the same", () => {
    // The ordinary row: what the bank took is what the shop lost, and the sentence must not
    // grow a clause about a difference that does not exist.
    const receipt = chargebackCloseReceipt({
      lost: "487.00 EGP",
      total: "487.00 EGP",
      bankTook: "487.00 EGP",
      platformCarried: "0.00 EGP",
    });

    expect(receipt).toContain("the bank took 487.00 EGP of the 487.00 EGP it charged");
    expect(receipt).not.toContain("platform carries");
    expect(receipt).not.toContain("recorded as the shop's loss");
  });
});

describe("the lost-chargeback close that cancels a queued refund", () => {
  it("labels the control with what it will do, and only on the row where it does it", () => {
    // The pending row ends a refund, so the label says so.
    expect(chargebackCloseLabel(true)).toBe("Record loss, cancel refund");
    // The row where nothing is queued keeps the wording it had: no refund of the buyer's
    // is cancelled there, and saying it was would be a false receipt before the fact.
    expect(chargebackCloseLabel(false)).toBe("Record chargeback loss");
  });

  it("uses the button's word for the act in the sentence under it", () => {
    const note = chargebackCloseNote(true);
    expect(note).toContain("the queued refund is cancelled");
    // The word the button and the sentence used to disagree about.
    expect(note).not.toMatch(/abandon/i);

    const other = chargebackCloseNote(false);
    expect(other).not.toMatch(/cancel|abandon/i);
  });

  it("refuses the close with the same word, in the string the screen prints verbatim", () => {
    const check = lostChargebackCloseable(pendingRow);
    expect(check.ok).toBe(false);
    const reason = String((check as { reason?: string }).reason ?? "");
    expect(reason).toMatch(/cancels the queued refund/);
    expect(reason).not.toMatch(/abandon/i);
  });

  it("names every answer the provider can give, not the two the sentence used to list", () => {
    // Four answers reach this close: nothing live writes the loss, and in flight, already
    // refunded or unreadable all stop with the route's own 409. A sentence that lists two
    // of them reads as a closed list, and a closed list that is not closed is the same
    // defect as a receipt that says nothing moved.
    for (const text of [
      chargebackCloseNote(true),
      String((lostChargebackCloseable(pendingRow) as { reason?: string }).reason ?? ""),
    ]) {
      expect(text).toMatch(/cancel/);
      expect(text).toMatch(/in flight/);
      expect(text).toMatch(/already refunded/);
      expect(text).toMatch(/cannot be read/);
    }
  });

  it("tells the operator what it cancelled and for how much on the pending path", () => {
    const receipt = chargebackCloseReceipt({
      lost: "487.00 EGP",
      total: "487.00 EGP",
      cancelledRefund: "250.00 EGP",
    });
    expect(receipt).toContain("250.00 EGP");
    expect(receipt).toContain("cancelled and will not be sent");
    // The sentence that was the only confirmation of a cancelled refund and said the
    // opposite of what happened.
    expect(receipt).not.toContain("nothing was moved");
  });

  it("keeps the sentence it had on the path that moves nothing", () => {
    const receipt = chargebackCloseReceipt({ lost: "487.00 EGP", total: "487.00 EGP" });
    expect(receipt).toContain("nothing was moved");
    expect(receipt).not.toMatch(/cancel/i);
  });
});

describe("the receipt when the close recorded no loss at all", () => {
  const zero = (why: "never-collected" | "earning-already-gone" | "fee-never-recorded") =>
    chargebackCloseReceipt({
      lost: "0.00 EGP",
      total: "487.00 EGP",
      bankTook: "487.00 EGP",
      platformCarried: "487.00 EGP",
      nothingRecordedBecause: why,
    });

  it("says nothing is recorded rather than naming who carried a loss nobody recorded", () => {
    // The state a destination-charge close reaches: the planner writes no debit, so the row holds
    // no loss. The difference clause would say "the platform carries the other 487.00" and "the shop
    // had earned no more than that" - naming the one party that lost nothing and asserting an
    // earning the shop did have. Every one of those clauses is false here.
    for (const why of ["never-collected", "earning-already-gone", "fee-never-recorded"] as const) {
      const receipt = zero(why);
      expect(receipt).toContain("The chargeback loss is not recorded on the order:");
      expect(receipt).toContain("the bank took 487.00 EGP of the 487.00 EGP it charged");
      expect(receipt).toContain("no loss is recorded against the shop");
      expect(receipt).not.toContain("The platform carries the other");
      expect(receipt).not.toContain("because the shop had earned no more than that");
      expect(receipt).not.toContain("0.00 EGP is recorded");
    }
  });

  it("names where the money was, one sentence per state", () => {
    expect(zero("never-collected")).toContain("the money never entered the platform's wallet");
    expect(zero("earning-already-gone")).toContain("the wallet had already given up this order's earning");
    expect(zero("fee-never-recorded")).toContain("the platform fee was never recorded on this order");
  });

  it("keeps the difference clause when something WAS recorded", () => {
    // The guard on the other side: a row that recorded a real loss keeps the sentence that names
    // both figures and who carries the difference.
    const receipt = chargebackCloseReceipt({
      lost: "306.00 EGP",
      total: "400.00 EGP",
      bankTook: "400.00 EGP",
      platformCarried: "94.00 EGP",
    });
    expect(receipt).toContain("306.00 EGP of it is recorded as the shop's loss");
    expect(receipt).toContain("The platform carries the other 94.00 EGP");
    expect(receipt).not.toContain("not recorded on the order");
  });
});

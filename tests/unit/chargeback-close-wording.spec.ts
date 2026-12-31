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

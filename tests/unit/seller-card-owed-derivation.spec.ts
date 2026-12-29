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
import { REFUND_UNPRICED_STATES, refundOwedReading } from "@packages/utils/order-status";

// The two sentences the card prints on a row that records no amount, written once because
// five cases assert them and five copies drift. What the cases are about is the words a
// seller reads, so the words live in one place and every case compares to it.
const UNPRICED_NOTE =
  "This row records no amount for this order's refund, so this card does not name one. " +
  "A refund sent from it is priced from the order or the case behind it. " +
  "Check the order before sending anything: the refund may already have gone back.";
const UNPRICED_FAILED_NOTE =
  "This refund could not be sent automatically, and this row records no amount for it, so this card does not name one. " +
  "A refund sent from it is priced from the order or the case behind it. " +
  "Check the order before sending anything: the refund may already have gone back.";

describe("the seller's owed figure on an unsent refund", () => {
  it("is what the order still owes, not a cap larger than the order", () => {
    const summary = orderPaymentSummary(
      {
        status: "Paid",
        total: 300,
        refundStatus: "pending",
        refundOwedMinor: 50000, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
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
        refundOwedMinor: 20000, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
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
        refundSettledMinor: 10000, refundedMinor: null, refundUnattributedAt: null, },
      false,
    );
    expect(summary.owed).toBe(200);
    expect(summary.refunded).toBe(100);
    expect(summary.statusText).toBe("Paid, partly refunded, another refund requested");
    expect(summary.tone).toBe("attention");
  });

  it("keeps the words, not a number, on a row that records no cap", () => {
    const summary = orderPaymentSummary(
      { status: "Cancelled", total: 300, refundStatus: "pending", refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.statusText).toBe("Cancelled, refund pending");
  });
});

describe("a held refund whose amount nobody recorded", () => {
  it("names no figure and says the row records no amount", () => {
    // `refundOwedOf` is `refundStillOwedMinor / 100`, so on this shape it answers the whole
    // order (measured: 300 here), not zero. The card names nothing because it reads the
    // classification rather than that reader - and a figure there would read as priced work,
    // the same mistake the admin queue avoids by returning null
    // (refundOutstanding, apps/admin-ui/src/utils/refund-queue.ts:201-220).
    const summary = orderPaymentSummary(
      { status: "Paid", total: 300, refundStatus: "manual", refundOwedMinor: null, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.statusText).toBe("Paid, refund needs a person");
    expect(summary.note).toMatch(/records no amount/);
    expect(summary.note).not.toMatch(/0\.00/);
  });
});

describe("the card's three answers agree with the total's", () => {
  // A settled partial beside a second refund nobody priced. The early return used to say
  // "another refund outstanding", which states a payment obligation the fields do not prove:
  // the released-reservation writer floors `refundedMinor` at the marker and clears cap, base
  // and note while leaving the order status (`case-decision.ts:705-714`), so this shape can
  // arrive with nothing left to send. These three cases pin what each status actually proves.
  const partialWithSecondRefund = (refundStatus: string) =>
    orderPaymentSummary(
      {
        status: "Paid",
        total: 300,
        refundStatus,
        refundOwedMinor: null,
        refundedMinor: 10000,
        refundSettledMinor: 10000,
        refundUnattributedAt: null,
      },
      false,
    );

  it("keeps the settled figure and says the second refund needs checking, not that it is outstanding", () => {
    const summary = partialWithSecondRefund("manual");
    expect(summary.statusText).toBe("Paid, partly refunded, another refund to check");
    expect(summary.statusText).not.toMatch(/outstanding/);
    expect(summary.tone).toBe("attention");
    expect(summary.owed).toBeUndefined();
    // The settled money stays on the card: it is money that went back.
    expect(summary.refunded).toBe(100);
    // The caveat the plain manual branch carries travels with the early return.
    expect(summary.note).toBe(UNPRICED_NOTE);
  });

  it("says a pending second refund needs checking too, because the release matches pending", () => {
    // `pending` is not proof the queue still owns the refund: the release matches
    // `reservationHoldingStatusClause`, which includes `pending` (`case-release.ts:74-79,
    // 102-107`), and it clears the cap without changing the status (`case-decision.ts:705-714`).
    const summary = partialWithSecondRefund("pending");
    expect(summary.statusText).toBe("Paid, partly refunded, another refund to check");
    expect(summary.note).toBe(UNPRICED_NOTE);
    expect(summary.note).not.toMatch(/queued/);
  });

  it("keeps the failed fact on a second refund but sends the seller to check as well", () => {
    const summary = partialWithSecondRefund("failed");
    expect(summary.statusText).toBe("Paid, partly refunded, another refund to check");
    expect(summary.note).toBe(UNPRICED_FAILED_NOTE);
    expect(summary.note).not.toMatch(/waiting for someone to send it/);
  });

  it("says nothing outstanding on a cap that is already covered", () => {
    // A positive cap with the money settled is a refund that is over, not a row waiting for
    // a person: the unpriced note would be false here, and so would "needs a person".
    const summary = orderPaymentSummary(
      {
        status: "Paid",
        total: 300,
        refundStatus: "manual",
        refundOwedMinor: 15000,
        // The base is where the marker stood when the cap was written: the whole cap settled
        // after it, so nothing is still owed.
        refundSettledBaseMinor: 0,
        refundSettledMinor: 15000, refundedMinor: null, refundUnattributedAt: null, },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.statusText).not.toMatch(/needs a person/);
    expect(summary.note ?? "").not.toMatch(/records no amount/);
  });

  // Verification outranks price. Both of these assert the sentence the seller is actually
  // told, not only that no figure was invented: a card can refuse to name a number and still
  // describe the row as a payment task, which is the wrong instruction for money that may
  // already have gone back (settle-pending-refund.ts:738-747).
  const VERIFY_NOTE =
    "This order's refund could not be checked with the payment provider, so this card does not say whether it went back. Nothing is waiting to be sent by hand until that check answers.";

  it("tells the seller the provider has not confirmed a capped unverified refund, and names no figure", () => {
    // The cap survives the pending -> unverified transition untouched (:759-776), so it is a
    // number written before the provider stopped answering, not money to send.
    const summary = orderPaymentSummary(
      { status: "Paid", total: 300, refundStatus: "unverified", refundOwedMinor: 45000, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.statusText).toBe("Paid, refund not confirmed");
    expect(summary.note).toBe(VERIFY_NOTE);
  });

  it("says the same on an unverified row with no cap, and never says someone is waiting to send it", () => {
    const summary = orderPaymentSummary(
      { status: "Paid", total: 300, refundStatus: "unverified", refundOwedMinor: null, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.note).toBe(VERIFY_NOTE);
    expect(summary.note).not.toMatch(/waiting for someone to send/);
    expect(summary.note).not.toMatch(/records no amount/);
  });

  it("keeps the send-it sentence on a failed refund, where the attempt really did not go through", () => {
    // `failed` is the one unpriced state where "could not be sent automatically" is true and a
    // person can act, so it keeps the sentence the manual arm must not use.
    const summary = orderPaymentSummary(
      { status: "Paid", total: 300, refundStatus: "failed", refundOwedMinor: null, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.note).toBe(UNPRICED_FAILED_NOTE);
    expect(summary.note).not.toMatch(/waiting for someone to send it/);
  });

  it("does not promise a payment task on a plain unpriced manual refund either", () => {
    // No cap and no provider read: the card knows only that no amount is recorded, and the
    // obligation may already have been released, so it sends the seller to the order.
    const summary = orderPaymentSummary(
      { status: "Paid", total: 300, refundStatus: "manual", refundOwedMinor: null, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      false,
    );
    expect(summary.owed).toBeUndefined();
    expect(summary.note).not.toMatch(/waiting for someone to send/);
    expect(summary.note).toMatch(/Check the order before sending anything/);
  });
});

describe("the unpriced state list and the reading agree", () => {
  it("reads every state the list names as unpriced, and keeps the verifying arm out of it", () => {
    // Two lists that have to stay in step by hand: REFUND_UNPRICED_STATES is what the reading
    // consults for `unpriced`, and `verifying` is its own answer ahead of both. A state added
    // to the list that the reading answers with another kind would make the card and the
    // payments total disagree about one row, which is the defect the classification exists to
    // prevent - so this case fails if either list moves without the other.
    for (const status of REFUND_UNPRICED_STATES) {
      const reading = refundOwedReading({ total: 300, refundStatus: status, refundOwedMinor: null });
      expect({ status, kind: reading.kind }).toEqual({ status, kind: "unpriced" });
    }
    // `unverified` is answered before the list is consulted, so it must not be in it: an entry
    // there would be dead weight that reads as if the list decided it.
    expect(REFUND_UNPRICED_STATES).not.toContain("unverified");
    expect(refundOwedReading({ total: 300, refundStatus: "unverified", refundOwedMinor: null }).kind).toBe(
      "verifying",
    );
    expect(refundOwedReading({ total: 300, refundStatus: "unverified", refundOwedMinor: 45000 }).kind).toBe(
      "verifying",
    );
  });
});


describe("the seller's explanation for a case closed after a chargeback", () => {
  const CASE_NOTE =
    "This refund case was recorded as closed after a chargeback. No separate payout is recorded for this case.";
  const NO_CASE_NOTE = UNPRICED_NOTE;
  const closed = { refundCaseCloseReason: "chargeback_closed_without_payout" as const };

  it("explains the closed case when the close cleared the order's refund status", () => {
    const summary = orderPaymentSummary({ status: "Paid", refundStatus: null, total: 500, ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, }, true);
    expect(summary.note).toBe(CASE_NOTE);
    expect(summary.statusText).toBe("Paid, case closed after a chargeback");
    expect(summary.tone).toBe("closed");
    // No figure: the case recorded a close, not an amount, and a number here would be a guess.
    expect(summary.owed).toBeUndefined();
    expect(summary.refunded).toBeUndefined();
  });

  it("reads the same on the other arm that can reach the same fact", () => {
    // The close can clear the order's status, and a row can keep its status beside the bank's
    // loss. One situation must not read as two, so every arm that carries the case's reason
    // returns the same card.
    const cleared = orderPaymentSummary({ status: "Paid", refundStatus: null, total: 500, ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, }, true);
    const keptStatus = orderPaymentSummary(
      { status: "Paid", refundStatus: "manual_pending", total: 500, ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      true,
    );
    const withLoss = orderPaymentSummary(
      { status: "Paid", refundStatus: null, total: 500, chargebackLostAt: "2026-12-12", ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      true,
    );
    expect(keptStatus).toEqual(cleared);
    expect(withLoss).toEqual(cleared);
  });

  it("keeps the no-amount check when the case records no close reason", () => {
    const summary = orderPaymentSummary(
      { status: "Paid", refundStatus: "manual_pending", total: 500, refundCaseCloseReason: null, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      true,
    );
    expect(summary.note).toBe(NO_CASE_NOTE);
  });

  it("keeps the loss arm's own words when the case records no close reason", () => {
    const summary = orderPaymentSummary(
      { status: "Paid", refundStatus: null, total: 500, chargebackLostAt: "2026-12-12", refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      true,
    );
    expect(summary.statusText).toBe("Paid, chargeback lost");
    expect(summary.note).toMatch(/chargeback was lost/);
  });

  it("never explains a row that records a figure", () => {
    // A hand settlement is the shape the reviewer named: refundStatus "refunded" with the
    // settled figures written at case-decision.ts:1066-1094. The card prices it, so a sentence
    // saying no payout is recorded would contradict the card's own numbers.
    const handSettled = orderPaymentSummary(
      {
        status: "Paid",
        total: 500,
        refundStatus: "refunded",
        refundedMinor: 50000,
        refundSettledMinor: 50000,
        refundSettledBaseMinor: 0,
        ...closed, refundUnattributedAt: null, },
      true,
    );
    expect(handSettled.statusText).toBe("Refunded in full");
    expect(handSettled.note ?? "").not.toBe(CASE_NOTE);

    // And a queued refund with a cap is priced too, on the pending arm the earlier test drives.
    const priced = orderPaymentSummary(
      { status: "Paid", total: 500, refundStatus: "pending", refundOwedMinor: 10000, ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      true,
    );
    expect(priced.owed).toBe(100);
    expect(priced.note ?? "").not.toBe(CASE_NOTE);
  });

  it("never explains a priced row on the loss arm either", () => {
    // The loss arm returns before the priced arm is reached, so it is the one place a case note
    // could still land on a row that records a figure. It asks the same question as the arm
    // below, and the answer here is no.
    const pricedLoss = orderPaymentSummary(
      {
        status: "Paid",
        total: 500,
        refundStatus: "pending",
        refundOwedMinor: 10000,
        chargebackLostAt: "2026-12-12",
        ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      true,
    );
    expect(pricedLoss.statusText).toBe("Paid, chargeback lost");
    expect(pricedLoss.note).toMatch(/chargeback was lost/);
    expect(pricedLoss.note ?? "").not.toBe(CASE_NOTE);
  });

  it("never explains over a provider answer still being waited for, or over an open dispute", () => {
    const verifying = orderPaymentSummary(
      { status: "Paid", total: 500, refundStatus: "unverified", ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, },
      true,
    );
    expect(verifying.note).toMatch(/could not be checked with the payment provider/);
    const disputed = orderPaymentSummary({ status: "Paid", total: 500, refundStatus: "disputed", ...closed, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null, }, true);
    expect(disputed.statusText).toBe("Paid, payment disputed");
  });
});

describe("a capless refund says where its figure would come from", () => {
  // The card used to stop at "this card does not name one", which is true and reads as
  // "nothing here is priced anywhere". A refund sent from a capless queued row is priced:
  // the automated sweep and the admin settle route both read `refundStillOwedMinor`, which
  // answers the order's total less what settled for a row whose writer recorded no cap
  // (`@packages/utils/order-status:545-546`). So the sentence names where the figure comes
  // from, and still puts no number on a row whose own record has none.
  const capless = (refundStatus: string) =>
    orderPaymentSummary(
      { status: "Paid", total: 300, refundStatus, refundOwedMinor: null, refundedMinor: null, refundUnattributedAt: null, refundSettledMinor: null },
      false,
    );

  it("says it on a manual row and on a case-owned row, in the same words", () => {
    const manual = capless("manual");
    const caseOwned = capless("manual_pending");
    expect(manual.note).toBe(UNPRICED_NOTE);
    expect(caseOwned.note).toBe(UNPRICED_NOTE);
    // One row, one answer. The two shapes are priced from different sources - the order for
    // `manual`, the owning case's decision amount for `manual_pending` - so a sentence naming
    // only one of them is false on the other, and two sentences would hand the seller the
    // split instead of closing it.
    expect(caseOwned.note).toBe(manual.note);
  });

  it("names no figure, and nothing that reads as a recorded amount", () => {
    const note = capless("manual").note ?? "";
    // No digits and no currency: a number on this card would read as the amount the row
    // records, and the row records none. That is the whole reason the sentence exists.
    expect(note).not.toMatch(/\d/);
    expect(note).not.toMatch(/EGP/);
    expect(note).toMatch(/priced from the order or the case behind it/);
  });

  it("keeps the check, because the refund may already have gone back", () => {
    // The pricing fact must not read as permission to send: a capless row cannot say whether
    // a queue still owns it or its reservation was released (`case-release.ts:74-79,102-107`).
    expect(capless("manual").note).toMatch(/Check the order before sending anything/);
    expect(capless("manual_pending").note).toMatch(/Check the order before sending anything/);
  });
});

// What the receipt sweep does with a delivered order, one decision at a time.
//
// Two cases carry the behaviour. The first is the one this cut changed: an order past the
// window whose only send FAILED. The attempt column is written by the failing send, so the
// earlier gate read it as "we asked them" and confirmed a buyer nobody reached; the gate is
// now the sent stamp, and this case is what reds if anything reads the attempt again.
//
// The other is the legacy common case: an order past the window whose reminder was sent and
// whose attempt column is null - every order reminded before the column existed. It must
// still confirm, so the gate cannot be simplified to "sent stamp and attempt".
import {
  RECEIPT_AUTO_CONFIRM_AFTER_MS,
  RECEIPT_REMINDER_AFTER_MS,
  receiptConfirmStep,
} from "../../apps/order-service/src/jobs/receipt-confirm-step";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-12T10:00:00Z").getTime();
const deliveredDaysAgo = (days: number) => new Date(NOW - days * DAY);

describe("receiptConfirmStep", () => {
  it("does not confirm a row whose only send failed, and asks it again", () => {
    // The attempt column is written by a send that failed, so it says the opposite of "the
    // buyer was asked". Reading it as an asking confirmed a buyer nobody reached and closed
    // their delivery-dispute route on it. This row now waits, and the reminder arm asks again
    // on every run - a transient failure recovers by itself.
    expect(
      receiptConfirmStep(
        { deliveredAt: deliveredDaysAgo(8), deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(3) },
        NOW,
      ),
    ).toBe("remind");
  });

  it("does not confirm a failed send even when the cash is recorded and the window has passed", () => {
    // The money case: cash recorded is the other half of the confirm gate, and a recorded
    // remittance is exactly when a seller's earning exists and the release clock would start.
    // An unasked buyer is still not a reason to start it.
    expect(
      receiptConfirmStep(
        {
          deliveredAt: deliveredDaysAgo(9),
          deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(4),
          paymentMethod: "Cash on Delivery",
          cashRemittedAt: deliveredDaysAgo(2),
        },
        NOW,
      ),
    ).toBe("remind");
  });

  it("confirms a row past the window that was reminded, even with no attempt recorded", () => {
    // The legacy common case: every order reminded before the attempt column existed. A
    // plain "attempt not null" gate strands all of them, and this case is what reds when
    // someone simplifies it.
    expect(
      receiptConfirmStep(
        { deliveredAt: deliveredDaysAgo(8), deliveryConfirmReminderSentAt: deliveredDaysAgo(3) },
        NOW,
      ),
    ).toBe("confirm");
  });

  it("asks a row past the window that was never asked anything", () => {
    // The defect this cut closes: today this row is confirmed, and the buyer's dispute route
    // closes on an order nobody was ever asked about. It falls through to the reminder
    // branch and is asked now, then confirms on a later run.
    expect(receiptConfirmStep({ deliveredAt: deliveredDaysAgo(8) }, NOW)).toBe("remind");
  });

  it("waits on a row inside the window that was already reminded", () => {
    expect(
      receiptConfirmStep(
        { deliveredAt: deliveredDaysAgo(6), deliveryConfirmReminderSentAt: deliveredDaysAgo(1) },
        NOW,
      ),
    ).toBe("wait");
  });

  it("asks a row at the reminder window that has not been asked", () => {
    expect(receiptConfirmStep({ deliveredAt: deliveredDaysAgo(5) }, NOW)).toBe("remind");
  });

  it("waits on a row younger than the reminder window", () => {
    expect(receiptConfirmStep({ deliveredAt: deliveredDaysAgo(4) }, NOW)).toBe("wait");
  });

  it("waits rather than guessing when the row carries no delivery date", () => {
    // The page filter excludes these; a caller that hands one in gets the answer that cannot
    // move money on a value that is not there.
    expect(receiptConfirmStep({ deliveredAt: null }, NOW)).toBe("wait");
  });

  it("keeps the two windows the sweep's own comment states", () => {
    // The numbers the copy and the docs quote: five days to the reminder, seven to the
    // confirm. Changing either is a product decision, and this is the line that says so.
    expect(RECEIPT_REMINDER_AFTER_MS).toBe(5 * DAY);
    expect(RECEIPT_AUTO_CONFIRM_AFTER_MS).toBe(7 * DAY);
  });

  it("holds a cash order past the window whose cash was never recorded, even with an attempt", () => {
    // The hold: an attempt or a reminder is no longer enough on its own. A COD order with no
    // remittance has no earning row - the writer refuses to earn without one - so confirming it
    // marked the order Paid with nothing behind the money. Reminded and attempted, and it still
    // waits rather than confirming.
    expect(
      receiptConfirmStep(
        {
          deliveredAt: deliveredDaysAgo(8),
          deliveryConfirmReminderSentAt: deliveredDaysAgo(6),
          deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(6),
          paymentMethod: "Cash on Delivery",
        },
        NOW,
      ),
    ).toBe("wait");
  });

  it("holds a COD order past the window whose cash was never recorded", () => {
    // The step asks `isCashOnDelivery` (packages/utils/payment-method.ts:11), not the canonical
    // label, so a case carrying an old label reds if that gate ever becomes a comparison against
    // "Cash on Delivery": measured, swapping the predicate for the literal reds exactly this case
    // and the one below, and nothing else. The predicate's own tolerance is pinned in
    // tests/unit/payment-method.spec.ts; what these two pin is that this step goes through it.
    expect(
      receiptConfirmStep(
        {
          deliveredAt: deliveredDaysAgo(8),
          deliveryConfirmReminderSentAt: deliveredDaysAgo(6),
          deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(6),
          paymentMethod: "COD",
        },
        NOW,
      ),
    ).toBe("wait");
  });

  it("holds a Cash-on-Delivery order past the window whose cash was never recorded", () => {
    expect(
      receiptConfirmStep(
        {
          deliveredAt: deliveredDaysAgo(8),
          deliveryConfirmReminderSentAt: deliveredDaysAgo(6),
          deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(6),
          paymentMethod: "Cash-on-Delivery",
        },
        NOW,
      ),
    ).toBe("wait");
  });

  it("still reminds a held cash order whose reminder was never sent, rather than confirming it", () => {
    // The reminder arm is untouched: an order the gate holds is still asked, because a buyer who
    // has not confirmed delivery should hear from us. Only the confirm arm is gated on the cash.
    expect(
      receiptConfirmStep(
        {
          deliveredAt: deliveredDaysAgo(8),
          deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(6),
          paymentMethod: "Cash on Delivery",
        },
        NOW,
      ),
    ).toBe("remind");
  });

  it("confirms the same cash order once its cash is recorded and the buyer was asked", () => {
    expect(
      receiptConfirmStep(
        {
          deliveredAt: deliveredDaysAgo(8),
          deliveryConfirmReminderSentAt: deliveredDaysAgo(6),
          deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(6),
          paymentMethod: "Cash on Delivery",
          cashRemittedAt: deliveredDaysAgo(2),
        },
        NOW,
      ),
    ).toBe("confirm");
  });

  it("leaves a card order alone: it has no cash to record and confirms once the buyer was asked", () => {
    expect(
      receiptConfirmStep(
        {
          deliveredAt: deliveredDaysAgo(8),
          deliveryConfirmReminderSentAt: deliveredDaysAgo(6),
          deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(6),
          paymentMethod: "Card payment (Stripe)",
        },
        NOW,
      ),
    ).toBe("confirm");
  });
});

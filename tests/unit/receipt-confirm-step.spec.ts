// What the receipt sweep does with a delivered order, one decision at a time.
//
// The case that matters is the fourth one: an order past the auto-confirm window whose
// reminder was sent and whose attempt column is null. That is every order reminded before
// the column existed, so it is the common case rather than an edge, and it is the case that
// breaks the moment someone simplifies the gate to "attempt not null". Its mutation is the
// one to keep: the simplified gate must red exactly it.
import {
  RECEIPT_AUTO_CONFIRM_AFTER_MS,
  RECEIPT_REMINDER_AFTER_MS,
  receiptConfirmStep,
} from "../../apps/order-service/src/jobs/receipt-confirm-step";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-12T10:00:00Z").getTime();
const deliveredDaysAgo = (days: number) => new Date(NOW - days * DAY);

describe("receiptConfirmStep", () => {
  it("confirms a row past the window that recorded an attempt, even with no reminder sent", () => {
    // The fix's whole point: the attempt is enough, so an order whose reminder could not be
    // delivered is not stuck forever waiting for a buyer who was never reached.
    expect(
      receiptConfirmStep(
        { deliveredAt: deliveredDaysAgo(8), deliveryConfirmReminderAttemptedAt: deliveredDaysAgo(3) },
        NOW,
      ),
    ).toBe("confirm");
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
});

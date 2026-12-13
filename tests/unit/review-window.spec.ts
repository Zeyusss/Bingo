// The review window: 100 days from the delivery, measured from the order's own record, and an
// honest "unknown" when nothing dates the delivery.
//
// The decision is Zeyad's, 2026-12-13: 100 days, refused rather than flagged, applied to create,
// edit and delete alike, existing reviews untouched. The clock reads the `deliveredAt` column
// first, then the order's log, then the buyer's confirmation.
import {
  REVIEW_WINDOW_DAYS,
  loggedDeliveryInstantOf,
  reviewWindowClosedForChange,
  reviewWindowClosedForNewReview,
  reviewWindowFor,
} from "@packages/utils/review-window";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-13T09:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

it("is the number the decision named, in one place", () => {
  expect(REVIEW_WINDOW_DAYS).toBe(100);
});

it("measures from the deliveredAt column and closes exactly 100 days later", () => {
  const delivered = daysAgo(10);
  const window = reviewWindowFor({ deliveredAt: delivered }, now);

  expect(window.clock).toBe("deliveredAt");
  expect(window.unknownClock).toBe(false);
  expect(window.closesAt?.toISOString()).toBe(
    new Date(delivered.getTime() + 100 * DAY).toISOString(),
  );
  expect(window.open).toBe(true);
});

it("is closed the day after the hundredth, and open on the hundredth itself", () => {
  const onTheDay = reviewWindowFor({ deliveredAt: daysAgo(100) }, now);
  expect(onTheDay.open).toBe(true);

  const theDayAfter = reviewWindowFor({ deliveredAt: new Date(now.getTime() - 101 * DAY) }, now);
  expect(theDayAfter.open).toBe(false);
});

it("falls back to the buyer's confirmation when the delivery was never stamped", () => {
  const window = reviewWindowFor({ deliveredAt: null, deliveryConfirmedAt: daysAgo(5) }, now);
  expect(window.clock).toBe("deliveryConfirmedAt");
  expect(window.open).toBe(true);
});

it("reads the order's log when the columns carry nothing, because two thirds of the delivered orders do", () => {
  const logged = daysAgo(30);
  const window = reviewWindowFor({ loggedDeliveredAt: logged }, now);
  expect(window.clock).toBe("delivery_log");
  expect(window.closesAt?.toISOString()).toBe(new Date(logged.getTime() + 100 * DAY).toISOString());
});

it("prefers the column over the log, so the window cannot move because a log row was written later", () => {
  const window = reviewWindowFor(
    { deliveredAt: daysAgo(40), loggedDeliveredAt: daysAgo(1) },
    now,
  );
  expect(window.clock).toBe("deliveredAt");
  expect(window.open).toBe(true);
  expect(window.closesAt?.toISOString()).toBe(
    new Date(daysAgo(40).getTime() + 100 * DAY).toISOString(),
  );
});

it("answers unknown rather than guessing a date when nothing dates the delivery, and stays open", () => {
  for (const input of [{}, { deliveredAt: null, deliveryConfirmedAt: null }, null, undefined]) {
    const window = reviewWindowFor(input as any, now);
    expect(window).toEqual({ clock: null, closesAt: null, open: true, unknownClock: true });
  }
});

it("reads the last delivered event out of the log, and answers null when the log has none", () => {
  const events = [
    { seq: 1, kind: "order_placed", at: "2026-12-01T00:00:00.000Z" },
    { seq: 2, kind: "delivered", at: "2026-12-05T00:00:00.000Z" },
    { seq: 3, kind: "delivered", at: "2026-12-06T00:00:00.000Z" },
  ];
  expect(loggedDeliveryInstantOf(events)?.toISOString()).toBe("2026-12-06T00:00:00.000Z");
  expect(loggedDeliveryInstantOf([{ seq: 1, kind: "order_placed" }])).toBeNull();
  expect(loggedDeliveryInstantOf([])).toBeNull();
  expect(loggedDeliveryInstantOf(null)).toBeNull();
});

it("names the day it closed in both refusals, in UTC so two readers cannot disagree", () => {
  const closesAt = new Date("2027-03-12T22:30:00.000Z");
  expect(reviewWindowClosedForNewReview(closesAt)).toBe(
    "A review of this order can be written until 12 March 2027. That window has closed, so a new review cannot be written here.",
  );
  expect(reviewWindowClosedForChange(closesAt)).toBe(
    "A review of this order can be changed until 12 March 2027. That window has closed, so this review can no longer be changed or deleted.",
  );
  // The same instant read in a zone ahead of UTC would be the 13th, which is why the sentence
  // fixes the zone rather than following the process.
  expect(reviewWindowClosedForChange(closesAt)).not.toContain("13 March");
  expect(reviewWindowClosedForNewReview(null)).toBe(
    "A review of this order can no longer be written here.",
  );
  expect(reviewWindowClosedForChange(null)).toBe(
    "This review can no longer be changed or deleted.",
  );
});

// "Today" on both dashboards was the server's day.
//
// Row 418. `startOfDay(new Date())` / `endOfDay(new Date())` from date-fns use the
// process's local timezone, which is UTC on the server. The sellers and buyers are
// in Egypt, so between Cairo midnight and UTC midnight the card was counting
// yesterday, and an order paid at 00:30 in Cairo landed on the previous day's
// figure - or on none.
//
// The window is now read from the timezone database, because Egypt is not a fixed
// offset: +2 in winter, +3 from the last Friday in April to the last Thursday in
// October. A hardcoded +2 would be an hour wrong for half the year, which is the
// same "right today" arithmetic this batch exists to remove.
import {
  MARKETPLACE_TIME_ZONE,
  businessDayWhere,
  businessDayWindow,
  startOfDayIn,
} from "../../packages/utils/day-window";

const iso = (d: Date) => d.toISOString();

it("is Cairo, not the server's zone", () => {
  expect(MARKETPLACE_TIME_ZONE).toBe("Africa/Cairo");
});

describe("winter, when Cairo is UTC+2", () => {
  it("starts the day at 22:00 UTC the evening before", () => {
    // 2026-12-06 18:32 in Cairo.
    const now = new Date("2026-12-06T16:32:00.000Z");
    const { start, end } = businessDayWindow(now);

    expect(iso(start)).toBe("2026-12-05T22:00:00.000Z");
    expect(iso(end)).toBe("2026-12-06T21:59:59.999Z");
  });

  it("puts an order paid just after Cairo midnight in today, not yesterday", () => {
    // 00:30 on 2026-12-06 in Cairo is 22:30 UTC on the 5th. The old window
    // (UTC 00:00 to 23:59 on the 6th) put it in neither day.
    const now = new Date("2026-12-05T22:30:00.000Z");
    const { start, end } = businessDayWindow(now);
    const paidAt = new Date("2026-12-05T22:30:00.000Z");

    expect(paidAt.getTime()).toBeGreaterThanOrEqual(start.getTime());
    expect(paidAt.getTime()).toBeLessThanOrEqual(end.getTime());
    // And the old, server-local day would have started six hours later:
    expect(iso(new Date(Date.UTC(2026, 11, 6, 0, 0, 0)))).toBe("2026-12-06T00:00:00.000Z");
  });
});

describe("summer, when Cairo is UTC+3", () => {
  it("starts the day at 21:00 UTC the evening before", () => {
    // 2026-07-15 is inside Egypt's daylight saving period.
    const now = new Date("2026-07-15T12:00:00.000Z");
    const { start, end } = businessDayWindow(now);

    expect(iso(start)).toBe("2026-07-14T21:00:00.000Z");
    expect(iso(end)).toBe("2026-07-15T20:59:59.999Z");
  });

  it("is an hour earlier than a hardcoded +2 would give", () => {
    const now = new Date("2026-07-15T12:00:00.000Z");
    const { start } = businessDayWindow(now);
    const naivePlusTwo = new Date(Date.UTC(2026, 6, 14, 22, 0, 0));
    expect(start.getTime()).toBe(naivePlusTwo.getTime() - 60 * 60 * 1000);
  });
});

describe("the DST changeover day itself", () => {
  it("ends the day at the next real midnight, not 24 hours after the start", () => {
    // Egypt moves the clock forward at the last Friday in April, so the day that
    // contains the change is 23 hours long.
    const now = new Date("2026-04-24T10:00:00.000Z");
    const { start, end } = businessDayWindow(now);
    const hours = (end.getTime() + 1 - start.getTime()) / (60 * 60 * 1000);

    expect(hours).toBe(23);
    expect(iso(startOfDayIn("Africa/Cairo", new Date("2026-04-25T10:00:00.000Z")))).toBe(
      "2026-04-24T21:00:00.000Z",
    );
  });
});

it("hands Prisma a gte/lte pair over the Cairo day", () => {
  const where = businessDayWhere(new Date("2026-12-06T16:32:00.000Z"));
  expect(iso(where.gte)).toBe("2026-12-05T22:00:00.000Z");
  expect(iso(where.lte)).toBe("2026-12-06T21:59:59.999Z");
});

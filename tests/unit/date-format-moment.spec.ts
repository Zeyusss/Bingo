// The moment a screen prints, in the marketplace's time.
//
// Every formatter in the module reads Africa/Cairo, the clock as well as the day, so an order's
// day and its clock agree for every reader and "when did this happen" has one answer. The first
// cut kept the reader's zone for moments, which made the day and the moment agree only for a
// reader in Cairo: the same defect, moved to a smaller set of readers.
//
// The values below are UTC instants with explicit expectations, so nothing here depends on the
// zone the process happens to run in - which is also why there are no process.env.TZ assignments:
// Node caches the zone at startup, so they would move nothing.
import { formatDay, formatDayShort, formatMoment, formatTime, formatWeekday } from "@packages/utils/date";

describe("formatMoment prints a moment in the marketplace's time", () => {
  it("prints the Cairo day and a padded 24-hour Cairo clock", () => {
    // 19:41Z is 21:41 in Cairo, the same day.
    expect(formatMoment("2026-12-09T19:41:00.000Z")).toBe("9 Dec 2026, 21:41");
    // 07:05Z is 09:05 in Cairo, and the minute is padded.
    expect(formatMoment("2026-01-05T07:05:00.000Z")).toBe("5 Jan 2026, 09:05");
  });

  it("never prints AM or PM, and never prints seconds", () => {
    const printed = formatMoment("2026-12-09T19:41:37.000Z");
    expect(printed).toBe("9 Dec 2026, 21:41");
    expect(/AM|PM/.test(printed)).toBe(false);
    expect(printed).not.toContain("37");
  });

  it("keeps midnight at 00 rather than 24", () => {
    expect(formatMoment("2026-12-10T22:00:00.000Z")).toBe("11 Dec 2026, 00:00");
    expect(formatTime("2026-12-10T22:00:00.000Z")).toBe("00:00");
  });

  it("reads its day and its time from the same instant, in the same zone", () => {
    const iso = "2026-12-10T22:50:24.000Z";
    expect(formatMoment(iso)).toBe("11 Dec 2026, 00:50");
    // The day half is the day the day formatter prints, which is the whole point of the pin.
    expect(formatMoment(iso).split(",")[0]).toBe(formatDay(iso));
  });

  it("prints an em dash when there is no readable moment", () => {
    expect(formatMoment(null)).toBe("\u2014");
    expect(formatMoment(undefined)).toBe("\u2014");
    expect(formatMoment("")).toBe("\u2014");
  });

  it("prints a clock with no AM or PM, and never with seconds", () => {
    expect(formatTime("2026-12-01T21:41:00Z")).toBe("23:41");
    expect(formatTime("2026-12-01T21:41:00Z")).not.toMatch(/AM|PM/i);
    expect(formatTime("not a date")).toBe("\u2014");
  });

  it("names the weekday of the marketplace's day", () => {
    // 1 December 2026 is a Tuesday; 22:30Z on the 1st is 00:30 on Wednesday the 2nd in Cairo,
    // so the weekday has to follow the day rather than the UTC date.
    expect(formatWeekday("2026-12-01T10:00:00Z")).toBe("Tuesday");
    expect(formatWeekday("2026-12-01T22:30:00Z")).toBe("Wednesday");
    expect(formatWeekday("nope")).toBe("\u2014");
  });

  it("prints a day and a month for a tick, and leaves a label that is not a date alone", () => {
    expect(formatDayShort("2026-12-09T10:00:00Z")).toBe("9 Dec");
    expect(formatDayShort("2026-12-09T22:30:00Z")).toBe("10 Dec");
    // A series labelled by something else keeps its own label: a dash here would replace a
    // label that was correct, which is why this one differs from the em dash the others return.
    expect(formatDayShort("Nov 07")).toBe("Nov 07");
  });
});

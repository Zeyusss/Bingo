// The moment a screen prints, when the value is a time and not just a day.
//
// formatMoment is the counterpart to formatDay for a timestamp. formatDay keeps the
// stored calendar day, so two readers in two zones see the same day on a money row. A
// moment is different: it means the reader's clock, so it may move with the zone - but
// its day and its time must come from the same instant. Reading the day off the ISO
// string and the time off the local clock prints a day that has already ended
// ("2 Dec 2026, 08:30" for an instant that is 3 December in Tokyo).
//
// The suite pins TZ=UTC (jest.unit.config.js), so the coherence case below cannot tell
// the mixed implementation apart here; it does on any machine that is not in UTC, and
// the exact-value cases pin the format everywhere.
import { formatDayShort, formatMoment, formatTime, formatWeekday } from "@packages/utils/date";

describe("formatMoment prints a moment in the reader's zone", () => {
  it("prints the day and a padded 24-hour time", () => {
    expect(formatMoment(new Date(2026, 11, 9, 21, 41))).toBe("9 Dec 2026, 21:41");
    expect(formatMoment(new Date(2026, 0, 5, 9, 5))).toBe("5 Jan 2026, 09:05");
  });

  it("never prints AM or PM, and never prints seconds", () => {
    const printed = formatMoment(new Date(2026, 11, 9, 21, 41, 37));
    expect(printed).toBe("9 Dec 2026, 21:41");
    expect(/AM|PM/.test(printed)).toBe(false);
    expect(printed).not.toContain("37");
  });

  it("reads its day and its time from the same instant", () => {
    const iso = "2026-12-02T23:30:00.000Z";
    const d = new Date(iso);
    const hour = String(d.getHours()).padStart(2, "0");
    const minute = String(d.getMinutes()).padStart(2, "0");
    expect(formatMoment(iso)).toBe(`${d.getDate()} Dec 2026, ${hour}:${minute}`);
  });

  it("prints an em dash when there is no readable moment", () => {
    expect(formatMoment(null)).toBe("\u2014");
    expect(formatMoment(undefined)).toBe("\u2014");
    expect(formatMoment("")).toBe("\u2014");
  });

  it("prints a clock with no AM or PM, and never with seconds", () => {
    expect(formatTime("2026-12-01T21:41:00Z")).toMatch(/^\d{2}:\d{2}$/);
    expect(formatTime("2026-12-01T21:41:00Z")).not.toMatch(/AM|PM/i);
    expect(formatTime("not a date")).toBe("\u2014");
  });

  it("names the weekday, in a word rather than a locale's abbreviation", () => {
    // 1 December 2026 is a Tuesday.
    expect(formatWeekday("2026-12-01T10:00:00Z")).toBe("Tuesday");
    expect(formatWeekday("nope")).toBe("\u2014");
  });

  it("prints a day and a month for a tick, and leaves a label that is not a date alone", () => {
    expect(formatDayShort("2026-12-09T10:00:00Z")).toBe("9 Dec");
    // A series labelled by something else keeps its own label: a dash here would replace a
    // label that was correct, which is why this one differs from the em dash the others return.
    expect(formatDayShort("Nov 07")).toBe("Nov 07");
  });
});

// The day a money row prints.
//
// formatDay reads the calendar day off the stored timestamp instead of going through
// `new Date()`, which formats in the runtime's zone: 2026-12-02T23:30:00.000Z is already
// 3 December in Cairo and in Tokyo. Two sellers looking at one payments row, or the
// server render and the browser, must not print two different days. This case runs the
// process east of UTC, so an implementation that reaches for a Date reddens here rather
// than in front of a seller.
import { formatDay, formatDayShort } from "@packages/utils/date";

const originalTZ = process.env.TZ;

describe("formatDay prints the stored calendar day, not the reader's", () => {
  afterEach(() => {
    process.env.TZ = originalTZ;
  });

  it("keeps 2 Dec 2026 for a timestamp that is already the 3rd east of UTC", () => {
    process.env.TZ = "Asia/Tokyo";
    expect(formatDay("2026-12-02T23:30:00.000Z")).toBe("2 Dec 2026");
    expect(formatDayShort("2026-12-02T23:30:00.000Z")).toBe("2 Dec");
  });

  it("prints the same day in a zone west of UTC", () => {
    process.env.TZ = "America/Los_Angeles";
    expect(formatDay("2026-12-02T00:30:00.000Z")).toBe("2 Dec 2026");
  });

  it("leaves a label it cannot parse alone instead of inventing a date", () => {
    // new Date("Nov 07") is 7 November 2001, so the fallback used to turn a chart's own
    // label into a different day. A label is not a date: pass it through, print a dash.
    expect(formatDayShort("Nov 07")).toBe("Nov 07");
    expect(formatDay("Nov 07")).toBe("\u2014");
  });

  it("prints an em dash when there is no readable date", () => {
    expect(formatDay(null)).toBe("\u2014");
    expect(formatDay("")).toBe("\u2014");
  });
});

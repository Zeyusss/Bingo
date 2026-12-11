// The day a money row prints.
//
// formatDay prints the marketplace's calendar day, Africa/Cairo. It used to print the calendar
// day out of the stored ISO string, which is the UTC day, and that is what made the buyer's
// order page and the admin's disagree about one stored row; the boundary that decision was
// made on is pinned in date-cairo-day.spec.ts. What is left here is the shape of the value:
// a date-only string, a label that is not a date, and nothing at all.
import { formatDay, formatDayShort } from "@packages/utils/date";

describe("formatDay on the values a row can hold", () => {
  it("reads a date-only string as that day", () => {
    expect(formatDay("2026-12-02")).toBe("2 Dec 2026");
    expect(formatDayShort("2026-12-02")).toBe("2 Dec");
  });

  it("leaves a label it cannot parse alone instead of inventing a date", () => {
    // new Date("Nov 07") is 7 November 2001, so the fallback used to turn a chart's own
    // label into a different day. A label is not a date: pass it through, print a dash.
    expect(formatDayShort("Nov 07")).toBe("Nov 07");
    expect(formatDay("Nov 07")).toBe("\u2014");
  });

  it("prints an em dash when there is no readable date", () => {
    expect(formatDay(null)).toBe("\u2014");
    expect(formatDay(undefined)).toBe("\u2014");
    expect(formatDay("")).toBe("\u2014");
    expect(formatDay("not a date")).toBe("\u2014");
  });
});

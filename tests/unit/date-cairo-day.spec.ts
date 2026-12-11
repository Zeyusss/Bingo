// One stored order, two screens, one day.
//
// Order 7d1372 has createdAt 2026-12-10T22:50:24Z, which is 00:50 on 11 December in Cairo.
// The buyer's order page printed "10 Dec 2026" for it and the admin order page printed the
// same stored field as "11 Dec 2026, 00:50": the day formatter read the calendar day out of
// the ISO string, which is the UTC day, while the moment formatter read the instant in the
// reader's zone. So the buyer's own page was a day early for every order placed after local
// midnight, and two screens disagreed about one row.
//
// This is the pair that would have caught it, and neither reviewer of the cut that shipped it
// could have: it needs two screens against one stored row.
//
// The process's zone cannot be changed after Node starts - assigning process.env.TZ does not
// move Date's local getters, which is why the cases below pin the boundary itself instead.
// Cairo is UTC+2, so the day turns over at 22:00Z, and an implementation that reads the UTC
// day prints the same string on both sides of that boundary. The word-month case is the other
// half: en-GB words are what stops "11 Dec" from being read as "10/12" in either locale.
import { formatDay, formatDayShort, formatMoment } from "@packages/utils/date";

// 00:50 on 11 December in Cairo, still the 10th in UTC.
const ORDER_CREATED_AT = "2026-12-10T22:50:24.000Z";

describe("the day one stored order prints on", () => {
  it("prints the 11th for an order created at 22:50Z", () => {
    expect(formatDay(ORDER_CREATED_AT)).toBe("11 Dec 2026");
    expect(formatDayShort(ORDER_CREATED_AT)).toBe("11 Dec");
  });

  it("turns the day over at 22:00Z, which is midnight in Cairo", () => {
    expect(formatDay("2026-12-10T21:59:59.000Z")).toBe("10 Dec 2026");
    expect(formatDay("2026-12-10T22:00:00.000Z")).toBe("11 Dec 2026");
    expect(formatDay("2026-12-11T21:59:59.000Z")).toBe("11 Dec 2026");
    expect(formatDay("2026-12-11T22:00:00.000Z")).toBe("12 Dec 2026");
  });

  // Cairo observes DST: EEST is UTC+3 from late April to late October, so the day turns over at
  // 21:00Z in summer and at 22:00Z in winter. An implementation that hardcoded +2 would pass
  // every other case in this file and print the wrong day for eight months of the year, so the
  // pair below has to show the offset moving rather than a single boundary.
  it("turns the day over at 21:00Z in summer, when Cairo is UTC+3", () => {
    expect(formatDay("2026-07-15T20:59:59.000Z")).toBe("15 Jul 2026");
    expect(formatDay("2026-07-15T21:00:00.000Z")).toBe("16 Jul 2026");
    expect(formatDay("2026-07-15T21:30:00.000Z")).toBe("16 Jul 2026");
  });

  it("turns the day over at 22:00Z in winter, when Cairo is UTC+2", () => {
    expect(formatDay("2026-01-15T21:59:59.000Z")).toBe("15 Jan 2026");
    expect(formatDay("2026-01-15T22:00:00.000Z")).toBe("16 Jan 2026");
  });

  it("prints the same day for a string, a Date and an epoch number of one instant", () => {
    const instant = new Date(ORDER_CREATED_AT);
    expect(formatDay(instant)).toBe("11 Dec 2026");
    expect(formatDay(instant.getTime())).toBe("11 Dec 2026");
    expect(formatDay(ORDER_CREATED_AT)).toBe("11 Dec 2026");
  });

  it("prints the day the moment formatter prints for a reader in the marketplace's zone", () => {
    // The buyer's browser, and the verifier's, are in Cairo. formatMoment reads the reader's
    // zone, so the Cairo moment is stood in for here by an explicit-zone formatter rather than
    // by moving this process: 00:50 on the 11th is the moment both screens must agree on.
    const cairoMoment = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(ORDER_CREATED_AT));
    expect(cairoMoment).toBe("11 Dec 2026, 00:50");
    expect(formatDay(ORDER_CREATED_AT)).toBe(cairoMoment.split(",")[0]);
  });

  it("prints the month as a word, so 11 Dec cannot be read as 10/12", () => {
    const printed = formatDay(ORDER_CREATED_AT);
    expect(printed).toBe("11 Dec 2026");
    expect(printed).not.toMatch(/\d{1,2}\/\d{1,2}/);
    expect(printed).not.toMatch(/^[A-Z][a-z]{2}\s/);
    expect(formatMoment(ORDER_CREATED_AT)).not.toMatch(/\d{1,2}\/\d{1,2}/);
  });
});

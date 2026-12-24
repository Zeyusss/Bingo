// The day a business day means, in the business's own timezone.
//
// Row 418. Both dashboards' "Paid orders today" counted `startOfDay(now)` to
// `endOfDay(now)` from date-fns, which is the *server's* local day. The server
// runs in UTC, the sellers and buyers are in Egypt, and Egyptian midnight is not
// UTC midnight - so for two hours every night the card was counting the wrong
// day, and an order placed at 23:30 in Cairo appeared on the next day's figure
// or on none.
//
// The timezone is Africa/Cairo, and it is not a fixed offset: Egypt reintroduced
// daylight saving in 2023, so the offset is +2 in winter and +3 from the last
// Friday in April to the last Thursday in October. A hardcoded +2 would be an
// hour wrong for half the year - which is exactly the kind of "right today"
// arithmetic this batch exists to remove. So the offset is read from the
// timezone database through Intl, at the moment that matters.
//
// This is the one place the tree spells the zone, and there is one name for it. It used to be two:
// `BUSINESS_TIME_ZONE` here and `MARKETPLACE_TIME_ZONE` in `date.ts`, the second bound to the first.
// An alias is two names that can still be changed apart, and the direction that matters is the one
// that fails quietly - someone moving the marketplace edits the constant that reads like the concept
// and every call site under the other name stays on Cairo. So the second name is gone and the
// literal lives here.
//
// One production place still spells it: `apps/order-service/src/jobs/case-photo-sweep.schedule.ts`,
// because `scripts/check-job-timezones.js` reads that argument out of the source without executing
// it and reports an expression it cannot read. `marketplace-zone-one-literal.spec.ts` exempts that
// file by name and says why.
export const MARKETPLACE_TIME_ZONE = "Africa/Cairo";

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

const partsIn = (date: Date, timeZone: string): Parts => {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const out: Record<string, number> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    // en-US with hour12:false renders midnight as 24 in some ICU versions.
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
};

/** Minutes the zone is ahead of UTC at that instant (Cairo: 120 or 180). */
const offsetMinutesAt = (date: Date, timeZone: string): number => {
  const p = partsIn(date, timeZone);
  const asIfUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return (asIfUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000;
};

/**
 * The calendar day the clock in `timeZone` reads at `at`, as `YYYY-MM-DD`.
 *
 * The day a person in that zone would name, which is not the first ten characters of the
 * stored string: a decision made at 01:30 in Cairo is stored 23:30Z the day before, and slicing
 * the ISO string answers the previous day. Everything that prints or compares a day for a
 * person reads it through here.
 */
export const civilDayIn = (timeZone: string, at: Date = new Date()): string => {
  const p = partsIn(at, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
};

/** The instant the clock in `timeZone` reads 00:00 on the date `now` falls on. */
export const startOfDayIn = (timeZone: string, now: Date = new Date()): Date => {
  const p = partsIn(now, timeZone);
  const midnightAsIfUtc = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0);
  // Two passes: the first finds the offset at the naive instant, the second
  // re-reads it at the corrected one, which is what a DST change between now and
  // midnight requires. A third pass cannot move it further.
  const first = midnightAsIfUtc - offsetMinutesAt(new Date(midnightAsIfUtc), timeZone) * 60000;
  const second = midnightAsIfUtc - offsetMinutesAt(new Date(first), timeZone) * 60000;
  return new Date(second);
};

/**
 * The half-open window [start, end] of the business day `now` falls in, with
 * `end` one millisecond before the next day's start.
 *
 * Not `start + 24h - 1ms`: a day with a DST change in it is 23 or 25 hours long,
 * and the next day's start is the only thing that is true either way.
 */
export const businessDayWindow = (
  now: Date = new Date(),
  timeZone: string = MARKETPLACE_TIME_ZONE,
): { start: Date; end: Date } => {
  const start = startOfDayIn(timeZone, now);
  // 26 hours is safely inside the next local day whatever the offset does.
  const nextStart = startOfDayIn(timeZone, new Date(start.getTime() + 26 * 60 * 60 * 1000));
  return { start, end: new Date(nextStart.getTime() - 1) };
};

/**
 * The instant the clock in `timeZone` reads 00:00 on the first of a month. Same
 * two-pass offset correction as `startOfDayIn`: the offset at the naive instant,
 * then again at the corrected one, because a DST change between them moves it.
 */
const startOfMonthIn = (timeZone: string, year: number, month: number): Date => {
  const midnightAsIfUtc = Date.UTC(year, month - 1, 1, 0, 0, 0);
  const first = midnightAsIfUtc - offsetMinutesAt(new Date(midnightAsIfUtc), timeZone) * 60000;
  const second = midnightAsIfUtc - offsetMinutesAt(new Date(first), timeZone) * 60000;
  return new Date(second);
};

/**
 * The instant the clock in `timeZone` reads 00:00 on the first of the month `now`
 * falls in.
 *
 * The chart's `businessMonthsIn` needs month windows for labels; the wallet's
 * monthly payout cap needs the same instant on its own, and a second copy of this
 * arithmetic is how one of them ends up on UTC again.
 */
export const startOfBusinessMonthIn = (
  timeZone: string = MARKETPLACE_TIME_ZONE,
  now: Date = new Date(),
): Date => {
  const p = partsIn(now, timeZone);
  return startOfMonthIn(timeZone, p.year, p.month);
};

/** One business month: the label a chart prints, and the window it stands for. */
export type BusinessMonth = { label: string; start: Date; end: Date };

/**
 * The last `months` business months, oldest first, ending with the one `now` falls
 * in.
 *
 * The admin revenue chart bucketed with date-fns startOfMonth/endOfMonth, which is
 * the *server's* local month: the server runs in UTC, so a sale at 00:30 in Cairo on
 * the 1st was plotted in the previous month's column. Same defect as the seller's
 * daily chart, one size up - and the same consequence, an admin reconciling against
 * a month that does not match the month the money came in.
 */
export const businessMonthsIn = (
  months: number,
  now: Date = new Date(),
  timeZone: string = MARKETPLACE_TIME_ZONE,
): BusinessMonth[] => {
  const p = partsIn(now, timeZone);
  const current = p.year * 12 + (p.month - 1);
  const out: BusinessMonth[] = [];
  for (let back = months - 1; back >= 0; back--) {
    const index = current - back;
    const year = Math.floor(index / 12);
    const month = (index % 12) + 1;
    const next = index + 1;
    out.push({
      label: MONTHS[month - 1],
      start: startOfMonthIn(timeZone, year, month),
      // One millisecond before the next month starts: a month with a DST change in
      // it is not 30 days long, and the next start is the only true end.
      end: new Date(startOfMonthIn(timeZone, Math.floor(next / 12), (next % 12) + 1).getTime() - 1),
    });
  }
  return out;
};

/** One business day: the label a chart prints, and the window it stands for. */
export type BusinessDay = { label: string; start: Date; end: Date };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The last `days` business days, oldest first, ending with the one `now` falls in.
 *
 * The seller's revenue chart bucketed with date-fns `startOfDay`/`endOfDay`, which
 * is the *server's* local day: the server runs in UTC, so a sale at 00:30 in Cairo
 * fell in the previous day's column and the label beside it was the previous day's
 * date - row 418's defect, on the chart. Here the label and the window are both the
 * business day, read from the timezone database, so the columns are the seller's
 * own days and the numbers do not move under them at 02:00.
 *
 * Each day is found from a noon anchor rather than by stepping 24 hours from a
 * midnight: on a DST change a day is 23 or 25 hours long, and 24 hours before
 * midnight is 23:00 or 01:00 of the previous day - noon is inside that day either
 * way. The window itself is `businessDayWindow`, so consecutive days meet exactly.
 */
export const businessDaysIn = (
  days: number,
  now: Date = new Date(),
  timeZone: string = MARKETPLACE_TIME_ZONE,
): BusinessDay[] => {
  const todayStart = startOfDayIn(timeZone, now);
  const out: BusinessDay[] = [];
  for (let back = days - 1; back >= 0; back--) {
    const noon = new Date(todayStart.getTime() - back * 24 * 60 * 60 * 1000 + 12 * 60 * 60 * 1000);
    const p = partsIn(noon, timeZone);
    out.push({
      label: `${MONTHS[p.month - 1]} ${String(p.day).padStart(2, "0")}`,
      ...businessDayWindow(noon, timeZone),
    });
  }
  return out;
};

/** The window as a Prisma date filter: `createdAt: businessDayWhere()`. */
export const businessDayWhere = (now: Date = new Date()): { gte: Date; lte: Date } => {
  const { start, end } = businessDayWindow(now);
  return { gte: start, lte: end };
};

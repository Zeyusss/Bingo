// One date format on the seller's money surfaces.
//
// `toLocaleDateString()` with no argument formats in the runtime's locale, which on
// this stack is en-US: 9 December 2026 prints as 12/9/2026. A seller reading that in
// Cairo reads 12 September, and on a payments row the date is the only thing that
// says which payout a figure belongs to.
//
// The day is read off the stored timestamp rather than through `new Date(...)` and the
// reader's zone, the same way `dayLabelOf` in the withdrawals page does it: a row read
// by two sellers in two zones, or rendered once on the server and once in the browser,
// must not print two different days. Formatting is en-GB, month as a short word, so
// "9 Dec 2026" cannot be read the other way round.
const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

const asDate = (value: string | number | Date | null | undefined): Date | null => {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const partsOf = (value?: string | number | Date | null): { day: number; month: string; year: string } | null => {
  const iso = ISO_DAY.exec(String(value ?? ""));
  if (iso) {
    const month = MONTHS[Number(iso[2]) - 1];
    return month ? { day: Number(iso[3]), month, year: iso[1] } : null;
  }
  // A Date or an epoch number is a real instant. Anything else that is not an ISO
  // string is a label, and a label is not a date: `new Date("Nov 07")` parses as
  // 7 November 2001, so a chart labelled "Nov 07" printed "7 Nov" - a different day
  // than the one it named. Labels are left alone instead.
  if (!(value instanceof Date) && typeof value !== "number") return null;
  const date = asDate(value);
  if (!date) return null;
  return { day: date.getDate(), month: MONTHS[date.getMonth()], year: String(date.getFullYear()) };
};

/** "9 Dec 2026", or an em dash when there is no readable date. */
export const formatDay = (value?: string | number | Date | null): string => {
  const parts = partsOf(value);
  return parts ? `${parts.day} ${parts.month} ${parts.year}` : "\u2014";
};

/**
 * "9 Dec" for an axis tick. Anything that is not a date is returned as it came, so a
 * series labelled by something else keeps its own labels instead of printing a dash -
 * which is true now that a string that is not an ISO date is not parsed at all.
 */
export const formatDayShort = (value?: string | number | Date | null): string => {
  const parts = partsOf(value);
  if (parts) return `${parts.day} ${parts.month}`;
  return String(value ?? "");
};

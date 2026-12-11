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

/**
 * "9 Dec 2026, 21:41" for a moment, not a day.
 *
 * Day and time are read off the same instant in the reader's own zone, so they cannot
 * disagree about which day it is: a timestamp at 23:30 in Cairo prints 11 Dec 21:30 UTC's
 * day only if the two are read from the same clock, and reading one from the ISO string
 * and the other from the local clock printed a day that had already ended.
 *
 * `formatDay` keeps its own rule for a day-only value on a money surface, where two
 * readers must see the same day. A time is different: it means the reader's clock.
 *
 * The 24-hour time matches every screen that already prints one - the withdrawals queue,
 * cases, verifications and notifications all use
 * `toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })`. "9:41 PM" beside
 * "21:41" on two screens is the same defect in a smaller place.
 */
export const formatMoment = (value?: string | number | Date | null): string => {
  const date = asDate(value);
  if (!date) return "\u2014";
  const day = `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${day}, ${hour}:${minute}`;
};

/**
 * "21:41" - a time with no day attached, in the reader's own zone.
 *
 * The inbox, the event log and the cron list print a clock, and each of them asked for it with
 * an empty locales array: `toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })`.
 * An empty array falls back to the runtime locale exactly as no argument does, so those cells
 * printed "09:41 PM" in en-US and "21:41" in en-GB - the same mixed format this module exists
 * to remove, one cell away from the date beside it.
 */
export const formatTime = (value?: string | number | Date | null): string => {
  const date = asDate(value);
  if (!date) return "\u2014";
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${hour}:${minute}`;
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "Monday" - the weekday of a moment, in the reader's zone. Used where a date is a day name. */
export const formatWeekday = (value?: string | number | Date | null): string => {
  const date = asDate(value);
  if (!date) return "\u2014";
  return WEEKDAYS[date.getDay()];
};

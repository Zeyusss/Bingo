// One date format on the seller's money surfaces.
//
// `toLocaleDateString()` with no argument formats in the runtime's locale, which on
// this stack is en-US: 9 December 2026 prints as 12/9/2026. A seller reading that in
// Cairo reads 12 September, and on a payments row the date is the only thing that
// says which payout a figure belongs to. Formatting is en-GB, month as a short word, so
// "9 Dec 2026" cannot be read the other way round.
//
// A day is the marketplace's day: not the UTC day, and not the reader's. Reading it off
// the stored ISO string kept two readers in two zones in agreement and agreed on the wrong
// day. Order 7d1372 has createdAt 2026-12-10T22:50:24Z, which is 00:50 on 11 December in
// Cairo. The buyer's order page printed "10 Dec 2026" and the admin order page printed the
// same stored field as "11 Dec 2026, 00:50", because the day formatter read the string and
// the moment formatter read the instant. One order, two screens, two days, and the buyer's
// own page was the one that was wrong: every order placed after local midnight was a day
// early there.
//
// Bingo prices in EGP and its orders are placed in Egypt, so the Cairo day is the day that
// happened, and pinning it there makes the day stable across readers and across the server
// render as well as correct.
//
// Every formatter here reads MARKETPLACE_TIME_ZONE, the clock as well as the day. Times on Bingo
// are the marketplace's time, not the reader's, and that is deliberate: an order's day and its
// clock have to agree for every reader, and "when did this happen" has to have one answer. The
// first cut of this module kept the reader's zone for moments, which made the day and the moment
// agree only for a reader in Cairo - the same defect, moved to a smaller set of readers.
// The zone is spelled once, in `day-window.ts`, beside the reasoning about its DST. This module
// imports that one name and re-exports it, because the formatters below read it in this module's own
// scope and the callers of these formatters import it from here. One name, one literal: the second
// name this used to bind (`BUSINESS_TIME_ZONE`) is gone, and `marketplace-zone-one-literal.spec.ts`
// fails if it comes back.
import { MARKETPLACE_TIME_ZONE } from "./day-window";
export { MARKETPLACE_TIME_ZONE };
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

// The day, in the marketplace's zone. One formatter for the module: a formatter is not cheap
// and every row on a screen asks for it.
const ZONE = new Intl.DateTimeFormat("en-GB", {
  timeZone: MARKETPLACE_TIME_ZONE,
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  // h23 keeps midnight at "00" rather than some engines' "24".
  hourCycle: "h23",
  weekday: "long",
});

type ZoneParts = {
  day: number;
  month: string;
  year: string;
  hour: string;
  minute: string;
  weekday: string;
};

const partsInMarketplaceZone = (date: Date): ZoneParts => {
  const found: Record<string, string> = {};
  for (const part of ZONE.formatToParts(date)) found[part.type] = part.value;
  return {
    day: Number(found.day),
    month: found.month,
    year: found.year,
    hour: found.hour === "24" ? "00" : found.hour,
    minute: found.minute,
    weekday: found.weekday,
  };
};

const asDate = (value: string | number | Date | null | undefined): Date | null => {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const partsOf = (value?: string | number | Date | null): ZoneParts | null => {
  // A string that does not start with a calendar date is a label, and a label is not a date:
  // `new Date("Nov 07")` parses as 7 November 2001, so a chart labelled "Nov 07" printed
  // "7 Nov" - a different day than the one it named. Labels are left alone instead.
  if (typeof value === "string" && !ISO_DAY.test(value)) return null;
  const date = asDate(value);
  if (!date) return null;
  // The instant, read in the marketplace's zone. This used to read the calendar day out of
  // the ISO string, which is the UTC day: the day a row was created was a day early for
  // anything created after local midnight.
  return partsInMarketplaceZone(date);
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
 * Day and time are read off the same instant in the marketplace's zone - the same clock
 * `formatDay` reads, not the reader's - so they cannot disagree about which day it is: a
 * timestamp at 23:30 Cairo prints 11 Dec 21:30 only if both halves come from that one
 * clock, and reading one from the ISO string and the other from the local clock printed a
 * day that had already ended.
 *
 * A moment is the marketplace's for the same reason a day is: an order's clock has to have
 * one answer for the seller, the buyer and the admin reading it, and the reader's zone would
 * give each of them a different one. The first cut of this module kept the reader's zone for
 * moments, which made the day and the moment agree only for a reader in Cairo.
 *
 * The 24-hour time matches every screen that already prints one - the withdrawals queue,
 * cases, verifications and notifications all use
 * `toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })`. "9:41 PM" beside
 * "21:41" on two screens is the same defect in a smaller place.
 */
export const formatMoment = (value?: string | number | Date | null): string => {
  const parts = partsOf(value);
  if (!parts) return "\u2014";
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute}`;
};

/**
 * "21:41" - a time with no day attached, in the marketplace's zone, the same clock as the
 * day printed beside it.
 *
 * The inbox, the event log and the cron list print a clock, and each of them asked for it with
 * an empty locales array: `toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })`.
 * An empty array falls back to the runtime locale exactly as no argument does, so those cells
 * printed "09:41 PM" in en-US and "21:41" in en-GB - the same mixed format this module exists
 * to remove, one cell away from the date beside it.
 */
export const formatTime = (value?: string | number | Date | null): string => {
  const parts = partsOf(value);
  if (!parts) return "\u2014";
  return `${parts.hour}:${parts.minute}`;
};

/** "Monday" - the weekday of a moment, in the marketplace's zone. Used where a date is a day name. */
export const formatWeekday = (value?: string | number | Date | null): string => {
  const parts = partsOf(value);
  return parts ? parts.weekday : "\u2014";
};

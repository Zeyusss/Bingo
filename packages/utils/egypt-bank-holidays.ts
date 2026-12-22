// The days Egypt's banks are closed, for the promise a seller reads about their money.
//
// A withdrawal's arrival is counted in working days, and a window that spans Eid lands a day or two
// early without this file - the seller is told their money arrives on a day nobody is at the bank.
// That is a promise about money, in the market where Eid is the week they are watching it.
//
// Every entry carries where it came from and the day it was taken, because a holiday table with no
// provenance is a table nobody can check. Three certainties, and the difference matters:
//
//   official  - the Presidency's own published list for that year.
//   announced - a national holiday whose civil date is fixed by law, listed for that year by the
//               source but not yet published by the Presidency for that year.
//   tentative - an Islamic date. These move about eleven days a year and are confirmed against the
//               moon, so the date here is the calendar's prediction, not a decree. A promise that
//               lands on one of these can still be a day out, and saying so is the only honest way
//               to carry them.
//
// The horizon is asserted by `tests/unit/egypt-bank-holidays.spec.ts`: the table must cover at least
// six months past today, so a stale file reds CI instead of quietly promising a date that has passed.
export type HolidayCertainty = "official" | "announced" | "tentative";

export type BankHoliday = {
  /** Civil day, `YYYY-MM-DD`, in Cairo's own calendar. */
  date: string;
  name: string;
  source: string;
  /** The day this entry was read from its source. */
  takenAt: string;
  certainty: HolidayCertainty;
};

export const EGYPT_BANK_HOLIDAYS: readonly BankHoliday[] = [
  { date: "2026-01-07", name: "Coptic Christmas Day", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-01-25", name: "January 25th Revolution and National Police Day", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-01-29", name: "January 25th Revolution (observed)", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-03-19", name: "Eid Al-Fitr", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-03-20", name: "Eid Al-Fitr", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-03-21", name: "Eid Al-Fitr", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-03-22", name: "Eid Al-Fitr", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-03-23", name: "Eid Al-Fitr", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-04-13", name: "Sham El-Nessim", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-04-25", name: "Sinai Liberation Day", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-05-07", name: "Labor Day", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-05-26", name: "Arafat's Day", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-05-27", name: "Eid Al-Adha", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-05-28", name: "Eid Al-Adha", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-05-29", name: "Eid Al-Adha", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-05-30", name: "Eid Al-Adha", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-05-31", name: "Eid Al-Adha", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-06-18", name: "Islamic New Year", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-07-02", name: "June 30 Revolution", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-07-23", name: "July 23 Revolution Day", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-08-27", name: "Prophet Muhammad's Birthday", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2026-10-06", name: "Armed Forces Day", source: "https://www.presidency.eg/en/مصر/العطلات-الرسمية/", takenAt: "2026-12-21", certainty: "official" },
  { date: "2027-01-07", name: "Coptic Christmas Day", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-01-25", name: "January 25th Revolution", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-01-28", name: "January 25th Revolution (observed)", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-03-10", name: "Eid Al-Fitr", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-03-11", name: "Eid Al-Fitr", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-03-12", name: "Eid Al-Fitr", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-04-25", name: "Sinai Liberation Day", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-05-01", name: "Labor Day", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-05-03", name: "Spring Festival (Sham El-Nessim)", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-05-16", name: "Arafat's Day", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-05-17", name: "Eid Al-Adha", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-05-18", name: "Eid Al-Adha", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-05-19", name: "Eid Al-Adha", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-06-07", name: "Islamic New Year (Muharram)", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-06-30", name: "June 30 Revolution", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-07-01", name: "June 30 Revolution (observed)", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-07-23", name: "July 23 Revolution Day", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-08-15", name: "Prophet Muhammad's Birthday", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2027-10-06", name: "Armed Forces Day", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2027-10-07", name: "Armed Forces Day (observed)", source: "https://www.timeanddate.com/holidays/egypt/2027", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-01-07", name: "Coptic Christmas Day", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-01-25", name: "January 25th Revolution", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-01-27", name: "January 25th Revolution (observed)", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-02-27", name: "Eid Al-Fitr", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-02-28", name: "Eid Al-Fitr", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-02-29", name: "Eid Al-Fitr", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-04-17", name: "Spring Festival (Sham El-Nessim)", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-04-25", name: "Sinai Liberation Day", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-05-01", name: "Labor Day", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-05-05", name: "Arafat's Day", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-05-06", name: "Eid Al-Adha", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-05-07", name: "Eid Al-Adha", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-05-08", name: "Eid Al-Adha", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-05-26", name: "Islamic New Year (Muharram)", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-06-30", name: "June 30 Revolution", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-07-23", name: "July 23 Revolution Day", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-07-27", name: "July 23 Revolution Day (observed)", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },
  { date: "2028-08-04", name: "Prophet Muhammad's Birthday", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "tentative" },
  { date: "2028-10-06", name: "Armed Forces Day", source: "https://www.timeanddate.com/holidays/egypt/2028", takenAt: "2026-12-21", certainty: "announced" },];

/** A civil day, `n` days later, in the same `YYYY-MM-DD` calendar. */
const addDays = (iso: string, n: number): string => {
  const [y, m, d] = iso.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d + n));
  return day.toISOString().slice(0, 10);
};

/**
 * The civil days one entry occupies.
 *
 * A `tentative` entry is a calendar's prediction for an Islamic date, and the moon can move it a
 * day later - never earlier. So a tentative entry covers the day after it as well, and the count
 * treats that day as closed too: the promise then lands on the day the money is at the bank at
 * worst, which is the direction a promise about money has to err in.
 *
 * This is derived from `certainty` here rather than written per entry on purpose. A field somebody
 * has to remember to fill in on a new tentative row is exactly how a rule stops applying without
 * anything going red; a row marked `tentative` is covered the moment it is written.
 */
const daysCoveredBy = (holiday: BankHoliday): string[] =>
  holiday.certainty === "tentative" ? [holiday.date, addDays(holiday.date, 1)] : [holiday.date];

const BY_DAY = new Set(EGYPT_BANK_HOLIDAYS.flatMap(daysCoveredBy));

/** Whether Egypt's banks are closed on this civil day. */
export const isEgyptBankHoliday = (iso: string): boolean => BY_DAY.has(iso);

/** The last day this table covers, which the horizon test reads. */
export const egyptBankHolidaysCoverThrough = (): string =>
  EGYPT_BANK_HOLIDAYS.reduce((last, holiday) => (holiday.date > last ? holiday.date : last), "");

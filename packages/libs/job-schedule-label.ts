// What a cron expression means, in the words the cron dashboard prints beside it.
//
// The dashboard used to carry this as a hand-typed `frequency` string per job, in
// apps/admin-service's JOB_DISPLAY, beside the expression the service publishes. Nothing
// compared the two, so a schedule change left the label describing the schedule it used to
// have: the live page read "Every 3 days at 2:00 PM UTC" for a job registered as
// `0 14 */2 * *`, and no test could have caught it, because the label was the only copy of
// the fact and it was written by hand next to a table nobody re-read.
//
// So the words are derived here, from the expression, at the moment the cron is registered,
// and they travel to the page with it. scheduleJob is the only caller and it passes the zone
// it registered with, which is what makes the sentence able to name the clock - the one thing
// a bare expression cannot say.
//
// A shape this cannot read returns null rather than a guess. The scan in
// tests/unit/cron-schedule-label.spec.ts walks every scheduleJob call in the tree and fails on
// a null, so a new shape has to be taught here instead of being described by whatever the
// first reader thought it said. The refusals are deliberate and they are the useful half:
// a list of hours ("0 3,15 * * *") is a sentence with an "and" in it, and a day-of-month and a
// day-of-week together are an OR in cron, which reads as two schedules sharing one line.

// The names cron numbers from 0, Sunday first. 7 is Sunday again in a five-field expression.
const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const pad = (value: number): string => String(value).padStart(2, "0");

const ordinal = (value: number): string => {
  // 11, 12 and 13 take "th" whatever their last digit says.
  const tens = value % 100;
  if (tens >= 11 && tens <= 13) return `${value}th`;
  switch (value % 10) {
    case 1:
      return `${value}st`;
    case 2:
      return `${value}nd`;
    case 3:
      return `${value}rd`;
    default:
      return `${value}th`;
  }
};

// One number, and nothing else. "*" is not one, which is what keeps a wildcard out of the
// arms that need a value.
const single = (raw: string): number | null => {
  if (!/^\d+$/.test(raw)) return null;
  return Number(raw);
};

// The widest step each field can honestly describe. A step is only a cadence while it fits inside
// its own field, and for a field that starts at 1 the honest bound is one less than the field's
// width: `*/31` in day-of-month leaves the 1st and nothing else (1 + 31 = 32, outside the field),
// so the job fires once a month, 28 to 31 days apart - and "every 31 days" is a sentence about a
// schedule it does not have. `*/30` leaves the 1st and the 31st and is described (it is approximate
// across month ends, which is its own row and not this bound's business).
//
// Minutes start at 0, so the same arithmetic does not apply there: `*/60` leaves :00 alone and a job
// that fires at :00 every hour really does fire every 60 minutes. So that field keeps its width.
const FIELD_WIDTH = {
  minute: 60,
  hour: 24,
  dayOfMonth: 30,
  month: 12,
  dayOfWeek: 7,
} as const;

type FieldName = keyof typeof FIELD_WIDTH;

// A step over the whole field: `*/15` in minutes, `*/2` in days.
//
// A step wider than its field is not a cadence. Cron keeps the values that fall inside the field
// and drops the rest, so `*/90` in minutes fires at :00 and nothing else, and `*/40` in
// day-of-month fires on the 1st of each month - while a label built from the number says "every 90
// minutes" and "every 40 days" about a job that does neither (row 2043). Refused rather than
// described, because the reader has no way to tell a true cadence from a collapsed one: both read
// as a confident sentence.
//
// The bound is the widest step that still leaves more than one fire in the field: the field's width
// for a field that starts at 0, and one less for day-of-month, which starts at 1.
const stepOf = (raw: string, field: FieldName): number | null => {
  const match = /^\*\/(\d+)$/.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isInteger(value) || value < 1) return null;
  if (value > FIELD_WIDTH[field]) return null;
  return value;
};

// The zone as a person says it: the last segment of an IANA name, which turns
// "Africa/Cairo" into "Cairo" and leaves "UTC" alone. A zone written as a bare city
// ("Cairo") is not an IANA name and would have been refused at registration, so this
// reads names it knows rather than guessing at one it does not.
const clockName = (timezone: string | undefined): string | null => {
  const zone = String(timezone ?? "").trim();
  if (!zone) return null;
  const segments = zone.split("/");
  const last = segments[segments.length - 1].replace(/_/g, " ").trim();
  return last || null;
};

/**
 * The plain-language reading of a five-field cron expression, or null when this cannot
 * say it without guessing.
 *
 * `timezone` is the zone the job registered with. It is required by every arm that names
 * an hour: "Daily at 03:00" is true in every zone and means a different moment in each,
 * so a fixed hour on an unnamed clock has no sentence here.
 */
export const describeSchedule = (
  expression: string,
  timezone?: string,
): string | null => {
  const fields = String(expression ?? "").trim().split(/\s+/);
  // Five fields or nothing: a six-field expression carries seconds, which is a schedule
  // this page has no words for and no job in the tree writes.
  if (fields.length !== 5) return null;
  const [minuteField, hourField, dayOfMonthField, monthField, dayOfWeekField] = fields;

  // A month restriction needs a season in the sentence ("every March"), and no job in the
  // tree has one. Refusing it is the honest half of not having written that arm.
  if (monthField !== "*") return null;

  const everyMinutes = stepOf(minuteField, "minute");
  if (everyMinutes !== null) {
    // A step in minutes is a cadence only while the other fields are wide open; with an
    // hour pinned it is "four times inside that hour", which is a different sentence.
    if (hourField !== "*" || dayOfMonthField !== "*" || dayOfWeekField !== "*") return null;
    return everyMinutes === 1 ? "Every minute" : `Every ${everyMinutes} minutes`;
  }

  const minute = single(minuteField);
  if (minute === null || minute > 59) return null;

  if (hourField === "*") {
    if (dayOfMonthField !== "*" || dayOfWeekField !== "*") return null;
    return minute === 0 ? "Hourly" : `Hourly at :${pad(minute)}`;
  }

  const hour = single(hourField);
  if (hour === null || hour > 23) return null;

  const clock = clockName(timezone);
  if (!clock) return null;
  // 24-hour, because that is the clock every other column on this page prints: the run
  // this row is judged by reads "11 Dec 2026, 05:00", and a label beside it reading
  // "5:00 AM" invites the reader to check whether they are the same moment.
  const at = `${pad(hour)}:${pad(minute)} ${clock}`;

  if (dayOfMonthField === "*" && dayOfWeekField === "*") return `Daily at ${at}`;

  const everyDays = stepOf(dayOfMonthField, "dayOfMonth");
  if (everyDays !== null) {
    if (dayOfWeekField !== "*") return null;
    return `Every ${everyDays} days at ${at}`;
  }

  const dayOfMonth = single(dayOfMonthField);
  if (dayOfMonth !== null) {
    if (dayOfWeekField !== "*" || dayOfMonth < 1 || dayOfMonth > 31) return null;
    return `Monthly on the ${ordinal(dayOfMonth)} at ${at}`;
  }

  // Anything left in the day-of-month field is a shape this does not read (a list, a
  // range). Refused rather than skipped past, so a "0 3 1,15 * *" cannot fall through to
  // the day-of-week arm and come out as a weekly sentence.
  if (dayOfMonthField !== "*") return null;

  const dayOfWeek = single(dayOfWeekField);
  if (dayOfWeek === null || dayOfWeek > 7) return null;
  return `Weekly on ${DAY_NAMES[dayOfWeek % 7]} at ${at}`;
};

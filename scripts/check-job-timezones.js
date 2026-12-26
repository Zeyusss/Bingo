#!/usr/bin/env node
// A job scheduled at a fixed hour names the clock it means.
//
// node-cron reads an expression in the process timezone. Nothing in this repo
// pins the container's, so "3am" is whatever the base image happens to be set to,
// and a base-image or host change moves every fixed-hour job without anything
// saying so. The rule the cart jobs established, by passing `{ timezone: "UTC" }`,
// is the one this enforces: a fixed-hour job names its clock. Minute-level jobs
// (`*/15 * * * *`, `17 * * * *`) do not care and are not asked to.
//
// What counts as a fixed hour, because a matcher that only knows `3` is the
// reason this check needed widening:
//   "3"          one hour
//   "3,15"       a list of hours - and the comma is inside a quoted string, so
//                the argument splitter must not cut it in half
//   "9-17"       a range
//   "*/3", "*/6" a step over the hour field: specific hours, not every hour
// Anything else in the hour field (`*`) is not a fixed hour.
//
// A cron this scan cannot read is a failure, not a note. It used to print the
// call and exit 0, which made "the tool does not know" look exactly like "the
// tool found nothing" - the shape this whole check exists to remove. There is no
// interpolated cron in the tree today, so this costs nothing until someone
// writes one, and then they have to make it readable rather than quietly lose
// the check.
const fs = require("fs");
const path = require("path");

const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(full, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts")) {
      out.push(full);
    }
  }
  return out;
};

// Every job file under an app's src/jobs, at any depth: a job moved into a
// subdirectory is still a job, and a one-level read would stop seeing it.
const jobFiles = (root) => {
  const files = [];
  for (const app of fs.readdirSync(path.join(root, "apps"))) {
    walk(path.join(root, "apps", app, "src", "jobs"), files);
  }
  return files;
};

// The same glob read straight off the disk, through a different reader from the
// walk above. The walk is the thing a lost subtree breaks, so a count taken
// through it agrees with the loss and says nothing; this one is readdirSync's own
// recursion, with the walk's name rules spelled out again, and the two lists are
// compared by path. Measured on 58f93505: 11 job files on disk, 11 read.
const jobFilesOnDisk = (root) => {
  const apps = path.join(root, "apps");
  if (!fs.existsSync(apps)) return [];
  const out = [];
  for (const entry of fs.readdirSync(apps, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".spec.ts")) continue;
    const relative = path
      .relative(root, path.join(entry.parentPath, entry.name))
      .split(path.sep)
      .join("/");
    const parts = relative.split("/");
    if (parts.length < 5 || parts[0] !== "apps" || parts[2] !== "src" || parts[3] !== "jobs") continue;
    if (parts.some((part) => part === "node_modules" || part.startsWith("."))) continue;
    out.push(relative);
  }
  return out;
};

// The job files the disk has and the walk did not read. A partial read is a
// mismatch here rather than a number somebody chose, and the caller prints the
// names rather than only a count.
const unreadJobFiles = (root, read) => {
  const seen = new Set(read.map((file) => String(file).split(path.sep).join("/")));
  return jobFilesOnDisk(root).filter((file) => !seen.has(file));
};

// The arguments of the call whose "(" is at openIndex. Commas inside quotes are
// not separators, which is what makes a multi-hour expression one argument.
const splitArgs = (text, openIndex) => {
  const args = [];
  let depth = 0;
  let current = "";
  let quote = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      // The escape state is carried forward rather than read one character behind:
      // a string ending in a backslash would otherwise make its closing quote look
      // escaped and swallow the rest of the call.
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    // Comments are not code, and an apostrophe inside one ("don't") would open a
    // quote and swallow the rest of the call if it were read as code.
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      if (depth === 1) continue;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) {
        args.push(current);
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  return args;
};

// Comments out, string literals out: what is left is code, so a `timezone:` in a
// comment or in a message string cannot satisfy the rule.
const codeOnly = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/`(?:\\.|[^`\\])*`/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');

// The zone name is written twice in this tree, and the two literals are one fact: the schedule
// option says which clock a job fires on, and the audit line in auth.helper.ts says which clock a
// person is reading a timestamp in. A change to one alone leaves the record disagreeing with the
// clock, and nothing else in the tree compares them - so this scan does.
//
// It is a literal in a display call, not a schedule option, which is why the scan below could not
// see it: every arm of this file was about `scheduleJob` calls. Reading it here is the widening.
const DISPLAY_ZONE_SITE = path.join("apps", "auth-service", "src", "utils", "auth.helper.ts");
// The other half of the pair: the one schedule that means the local clock rather than UTC. The cart
// jobs name UTC on purpose and are not part of this comparison - a scan that held every zone to the
// audit line's would red the tree it was written on.
const LOCAL_CLOCK_JOB = path.join("apps", "order-service", "src", "jobs", "case-photo-sweep.schedule.ts");
// The audit line names its zone either as a literal or as the constant the tree defines for it.
// Reading that one definition is not a second implementation of the constant: it is reading the
// constant, which is the only place the zone is spelled. The schedule arm below still refuses an
// expression, and the two rules are not in tension - a `timezone:` argument is text a job is
// registered with, so expanding it would check a schedule nobody wrote, while a display zone has to
// be a value this scan can compare or the comparison below compares nothing.
const DISPLAY_ZONE_USE = /timeZone\s*:\s*(?:(['"`])([^'"`]*)\1|([A-Za-z_$][\w$]*))/;
const ZONE_CONSTANT = /export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(['"])([^'"]*)\2/g;

const lineOfIndex = (text, index) => text.slice(0, index).split("\n").length;

// The line the zone literal sits on, not the line the call starts on: this scan reports the call's
// line everywhere else, and here the fact being compared is the literal - a reader sent to the call
// would find the zone forty lines below it.
const zoneLiteralLine = (root, relative, zone) => {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, "utf8");
  const escaped = zone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const at = text.search(new RegExp("timezone\\s*:\\s*[\"'`]" + escaped + "[\"'`]", "i"));
  return at === -1 ? null : lineOfIndex(text, at);
};

const SCANNED_CONSTANT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

// Every `export const NAME = "..."` in the tree, by name. A name with more than one definition is
// not a value this scan can read, and neither is a name with none: both come back as counts so the
// report can say which it found rather than failing with a shape the reader has to guess.
const zoneConstants = (root) => {
  const found = new Map();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!SCANNED_CONSTANT.test(entry.name) || /\.(spec|test)\./.test(entry.name)) continue;
      const text = fs.readFileSync(full, "utf8");
      for (const match of text.matchAll(ZONE_CONSTANT)) {
        const list = found.get(match[1]) ?? [];
        list.push({ file: path.relative(root, full), zone: match[3], line: lineOfIndex(text, match.index) });
        found.set(match[1], list);
      }
    }
  };
  walk(path.join(root, "apps"));
  walk(path.join(root, "packages"));
  return found;
};

const displayZoneOf = (root) => {
  const file = path.join(root, DISPLAY_ZONE_SITE);
  if (!fs.existsSync(file)) return { state: "absent" };
  const text = fs.readFileSync(file, "utf8");
  const use = DISPLAY_ZONE_USE.exec(text);
  if (!use) return { state: "unreadable" };
  const line = lineOfIndex(text, use.index);
  if (use[2] !== undefined) return { state: "read", zone: use[2].trim(), line };
  const identifier = use[3];
  const definitions = zoneConstants(root).get(identifier) ?? [];
  if (definitions.length !== 1) {
    return { state: "unresolved", identifier, definitions: definitions.length, line };
  }
  return {
    state: "read",
    zone: definitions[0].zone.trim(),
    line,
    via: identifier,
    definedAt: `${definitions[0].file}:${definitions[0].line}`,
  };
};

// Naming a clock is a value, not the presence of a key. "local" is a string the
// presence test accepted and Intl rejects, so at base nothing registered at all:
// node-cron builds its TimeMatcher inside start(), which constructs
// Intl.DateTimeFormat with that zone and throws RangeError "Invalid time zone
// specified: local". No hour was ever chosen. What a value check buys is a scan
// that reports the call before the deploy, and a registration guard that names
// the job, the variable and the fix instead of the library's bare message.
const zoneOf = (call) => {
  const arg = call.args[3] ?? "";
  if (!/timezone\s*:/.test(codeOnly(arg))) return null;
  const literal = /timezone\s*:\s*(['"`])([^'"`]*)\1/.exec(arg);
  if (!literal) return UNRESOLVED;
  return literal[2].trim();
};
// zoneOf trims, and isValidZone trims again, so both halves read " Africa/Cairo "
// as the zone the developer meant rather than as a padded string to reject.

const isValidZone = (zone) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone.trim() });
    return true;
  } catch {
    return false;
  }
};

const namesAClock = (call) => {
  const zone = zoneOf(call);
  return typeof zone === "string" && isValidZone(zone);
};

const fixedHour = (cron) => {
  const fields = cron.trim().split(/\s+/);
  if (fields.length < 5) return false;
  const hour = fields[1];
  return /^\d+$/.test(hour) || /^\d+(,\d+)+$/.test(hour) || /^\d+-\d+$/.test(hour) || /^\*\/\d+$/.test(hour);
};

// A cron can be written in any of the three quotes. A template literal with an
// interpolation cannot be read statically, and saying so is the difference
// between a check that reports what it could not decide and one that skips the
// call entirely.
const UNRESOLVED = Symbol("unresolved-expression");

const expression = (call) => {
  const raw = (call.args[1] ?? "").trim();
  const quoted = raw.match(/^(['"`])([\s\S]*)\1$/);
  if (!quoted) return null;
  const value = quoted[2].trim();
  if (quoted[1] === "`" && value.includes("${")) return UNRESOLVED;
  return value;
};

// ─── The gap a schedule is allowed to leave ─────────────────────────────────
//
// Naming a clock says when a job runs; it does not say how far apart its runs may
// fall. The two are different questions and the second one is the one a schedule
// gets wrong quietly: "0 14 */3 * *" reads as every three days, fires on days 1, 4
// and 7 through 31, and so runs one day apart at every month end. Nothing in the
// expression says which of those was intended, and nothing in the repo said how
// stale a job's work was allowed to get.
//
// So each schedule declares its worst gap, in the comment block immediately above
// the call:
//
//   // max-gap: 1d
//   const dailyJob = scheduleJob('id', '0 10 * * *', handler, { timezone: 'UTC' });
//
// The declaration is a claim the job's author makes, and the walk below tests it
// against the expression. It is a comment beside the schedule rather than a table
// in this file because a table here drifts: the person changing a cron does not
// open this script, and the schedule they changed carries no statement of what it
// promises. It is not derived from the expression either, because a number read
// back out of the cron agrees with any cron, including the one that is wrong.
//
// A schedule with no declaration fails the run. Skipping it would make the guard
// decide only for the schedules that opted in, which is the same silence as not
// having it - the one job someone forgot to annotate is exactly the one nobody
// has looked at.
const DECLARATION = /max-gap:\s*(\d+)\s*([mhd])\b/;
const UNIT_MINUTES = { m: 1, h: 60, d: 24 * 60 };

const declaredGap = (text, callLine) => {
  const lines = text.split("\n");
  for (let i = callLine - 2; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("//")) break;
    const found = DECLARATION.exec(line);
    if (found) return Number(found[1]) * UNIT_MINUTES[found[2]];
  }
  return null;
};

// One field of a five-field expression: a list of values, ranges and steps, which
// is everything this repo writes. Anything else returns null so the caller reports
// the cron as unreadable rather than expanding a schedule nobody wrote.
const parseField = (raw, min, max) => {
  const values = new Set();
  for (const part of raw.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) return null;
    let lo = min;
    let hi = max;
    if (range !== "*") {
      const [loText, hiText] = range.split("-");
      lo = Number(loText);
      hi = hiText === undefined ? (stepText === undefined ? lo : max) : Number(hiText);
      if (!Number.isInteger(lo) || !Number.isInteger(hi)) return null;
      if (lo < min || hi > max || lo > hi) return null;
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
};

// A fixed window rather than "the next twelve months": a guard whose answer
// depends on the day it runs is one that fails on a month end nobody touched. This
// span carries two of every month end, a 28-day February (2027) and a 29-day one
// (2028), so every shape the day-of-month and day-of-week fields can take is inside
// it. The end moved from 2028-01-01 to 2028-04-01 for the second February: the
// earlier window claimed the 29-day case in this comment and stopped before it.
const WALK_FROM = Date.UTC(2026, 10, 1);
const WALK_TO = Date.UTC(2028, 3, 1);
const DAY_MS = 24 * 60 * 60 * 1000;

// A wall-clock time in a zone, as the instant it names.
//
// Two passes: the offset at the naive instant is a guess, and the offset at the instant that guess
// produces is the answer. One pass is wrong inside the hour a transition falls in, which is the only
// hour this whole function exists for.
// One formatter per zone: constructing one costs more than formatting with it, and the walk asks
// this question twice per fire, so a cadence call in a named zone paid for two constructions per
// fire - 31.8 seconds for "*/2 * * * *" with a zone before this cache.
const offsetFormatters = new Map();
const offsetFormatter = (zone) => {
  let formatter = offsetFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    offsetFormatters.set(zone, formatter);
  }
  return formatter;
};

const zoneOffsetMs = (t, zone) => {
  const parts = {};
  const formatter = offsetFormatter(zone);
  for (const part of formatter.formatToParts(new Date(t))) parts[part.type] = part.value;
  // Intl renders midnight as 24 in some locales; "en-CA" does, and 24:00 is the next day.
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +hour, +parts.minute) - t;
};

const wallToUtc = (y, m, d, hour, minute, zone) => {
  const naive = Date.UTC(y, m - 1, d, hour, minute);
  return naive - zoneOffsetMs(naive - zoneOffsetMs(naive, zone), zone);
};

/** The local calendar date and weekday at an instant, in a zone. */
const dayFormatters = new Map();
const dayFormatter = (zone) => {
  let formatter = dayFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormatters.set(zone, formatter);
  }
  return formatter;
};

const zoneDay = (t, zone) => {
  const parts = {};
  const formatter = dayFormatter(zone);
  for (const part of formatter.formatToParts(new Date(t))) parts[part.type] = part.value;
  const y = +parts.year;
  const m = +parts.month;
  const d = +parts.day;
  return { y, m, d, weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
};

// The longest stretch between two consecutive fires, in minutes, over the window.
// Fires are walked in order and the gap is taken as each one arrives, so nothing
// proportional to the number of fires is kept: "*/2 * * * *" is a quarter of a
// million fires in this span and it costs one loop.
//
// The walk reads the schedule's own zone. A cron in a zone is a promise about that zone's clock, and
// a clock with a daylight-saving transition has a day that is 23 or 25 hours long: a daily job on
// `Africa/Cairo` fires 25 hours apart across the fall-back night and 23 hours apart across the
// spring-forward one, and a walk in UTC reports 24 for both. That is the row this parameter closes -
// the declaration is a claim a person's clock can check, so the walk measures the person's clock.
//
// A zone this cannot resolve is a finding, not a silent UTC: the caller reports it rather than
// measuring a clock the job does not run on.
const gapWalk = (cron, zone = null) => {
  const fields = String(cron).trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseField(fields[0], 0, 59);
  const hours = parseField(fields[1], 0, 23);
  const days = parseField(fields[2], 1, 31);
  const months = parseField(fields[3], 1, 12);
  const weekdays = parseField(fields[4], 0, 7);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  // Both spellings of Sunday, as cron allows.
  if (weekdays.has(7)) weekdays.add(0);
  // A restricted day-of-month and a restricted day-of-week are an OR in cron, not
  // an AND: "0 3 1 * 0" runs on the first and on every Sunday.
  const domStar = fields[2] === "*";
  const dowStar = fields[4] === "*";
  const mins = [...minutes].sort((a, b) => a - b);
  const hrs = [...hours].sort((a, b) => a - b);
  let last = null;
  let worst = 0;
  let fires = 0;
  const zoned = typeof zone === "string" && zone.length > 0;
  let zoneError = null;
  if (zoned) {
    try {
      // A zone is resolvable or this throws; asking once here keeps the throw out of the loop.
      zoneOffsetMs(WALK_FROM, zone);
    } catch (error) {
      zoneError = String(error && error.message ? error.message : error);
    }
  }
  if (zoneError) return { worstMinutes: 0, fires: 0, zoneError };
  // The local days the window touches, so a 25-hour day is walked once rather than twice or not at
  // all: stepping by a fixed day in UTC lands on some local dates twice across a transition.
  const seenDays = new Set();
  for (let day = WALK_FROM - DAY_MS; day < WALK_TO + DAY_MS; day += DAY_MS) {
    const utcAt = new Date(day);
    const local = zoned
      ? zoneDay(day, zone)
      : {
          y: utcAt.getUTCFullYear(),
          m: utcAt.getUTCMonth() + 1,
          d: utcAt.getUTCDate(),
          weekday: utcAt.getUTCDay(),
        };
    const key = `${local.y}-${local.m}-${local.d}`;
    if (seenDays.has(key)) continue;
    seenDays.add(key);
    if (!months.has(local.m)) continue;
    const domOk = days.has(local.d);
    const dowOk = weekdays.has(local.weekday);
    const dayOk = domStar && dowStar ? true : domStar ? dowOk : dowStar ? domOk : domOk || dowOk;
    if (!dayOk) continue;
    for (const h of hrs) {
      for (const m of mins) {
        const t = zoned
          ? wallToUtc(local.y, local.m, local.d, h, m, zone)
          : Date.UTC(local.y, local.m - 1, local.d, h, m);
        fires += 1;
        if (last !== null && t - last > worst) worst = t - last;
        last = t;
      }
    }
  }
  return { worstMinutes: worst / (60 * 1000), fires };
};

const humanGap = (minutes) => {
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
};

const scanJobTimezones = (root) => {
  const files = jobFiles(root);
  const calls = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const re = /scheduleJob\s*\(/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const line = text.slice(0, match.index).split("\n").length;
      calls.push({
        file: path.relative(root, file),
        line,
        args: splitArgs(text, text.indexOf("(", match.index)),
        declared: declaredGap(text, line),
      });
    }
  }
  const unresolved = [];
  const offenders = calls
    .filter((call) => {
      const cron = expression(call);
      if (cron === UNRESOLVED) {
        unresolved.push(`${call.file}:${call.line} cron is a template literal this scan cannot read`);
        return false;
      }
      // The zone question comes before the fixed-hour gate, because the
      // registration guard asks it of every job: a cadence call with a zone the
      // process does not know throws at boot, and a scan that only looked at
      // fixed-hour calls would stay silent about it.
      const zone = zoneOf(call);
      if (zone === UNRESOLVED) {
        unresolved.push(`${call.file}:${call.line} timezone is an expression this scan cannot read`);
        return false;
      }
      if (typeof zone === "string" && !isValidZone(zone)) return true;
      if (typeof cron !== "string" || !fixedHour(cron)) return false;
      return zone === null;
    })
    .map((call) => {
      const zone = zoneOf(call);
      return `${call.file}:${call.line} ${String(expression(call))}${typeof zone === "string" ? ` (${zone})` : ""}`;
    });
  const undeclared = [];
  const overruns = [];
  const neverFires = [];
  for (const call of calls) {
    const cron = expression(call);
    // An unreadable cron is already a finding above, and a call whose timezone is
    // an expression has nothing to walk; both are reported where they are found.
    if (typeof cron !== "string") continue;
    // A zone that is not a real zone is already an offender above, and the walk would only add a
    // second line about the same call: one finding per call, where it is found.
    const callZone = zoneOf(call);
    if (typeof callZone === "string" && !isValidZone(callZone)) continue;
    const walk = gapWalk(cron, callZone);
    if (walk && walk.zoneError) {
      unresolved.push(`${call.file}:${call.line} timezone could not be resolved, so its gap cannot be measured: ${walk.zoneError}`);
      continue;
    }
    if (!walk) {
      unresolved.push(`${call.file}:${call.line} cron "${cron}" is not a shape this walk can expand`);
      continue;
    }
    // A walk with fewer than two fires in it has no gap to measure, and a zero gap is
    // inside every declaration: "0 0 30 2 *" (30 February) and "0 0 31 2,4,6,9,11 *"
    // passed every check here while never running at all, and "0 0 29 2 *" - the
    // ordinary way to write leap day - fires exactly once inside this window and
    // passed the same way. The declaration is a promise about the distance between
    // runs, so a schedule with no two runs to measure cannot keep it.
    if (walk.fires < 2) {
      const from = new Date(WALK_FROM).toISOString().slice(0, 10);
      const to = new Date(WALK_TO).toISOString().slice(0, 10);
      const runs = walk.fires === 0 ? "never fires" : "fires once";
      neverFires.push(
        `${call.file}:${call.line} ${cron} ${runs} between ${from} and ${to}, so there is no distance to hold its declaration to`
      );
      continue;
    }
    if (call.declared === null) {
      undeclared.push(`${call.file}:${call.line} ${cron} declares no maximum gap (add "// max-gap: 1d" above the call)`);
      continue;
    }
    if (walk.worstMinutes > call.declared) {
      overruns.push(
        `${call.file}:${call.line} ${cron} fires at worst every ${humanGap(walk.worstMinutes)}, and declares ${humanGap(call.declared)}`
      );
    }
  }
  // The second literal, and only its partner. The audit line prints the local clock; the photo
  // sweep fires on it; every other job that names a zone names UTC on purpose. So the comparison is
  // between these two sites, and a change to either one alone is a finding rather than a silent
  // disagreement between the clock a job fires on and the clock a record says it fired on.
  const displayZone = displayZoneOf(root);
  const zoneDisagreements = [];
  const localClockCalls = calls.filter((call) => call.file === LOCAL_CLOCK_JOB);
  const localClockZone = localClockCalls.map(zoneOf).find((zone) => typeof zone === "string") ?? null;
  if (displayZone.state === "read") {
    if (localClockZone === null) {
      zoneDisagreements.push(
        `${LOCAL_CLOCK_JOB} names no readable zone, so it was not compared to ${DISPLAY_ZONE_SITE}:${displayZone.line} (${displayZone.zone})`
      );
    } else if (localClockZone !== displayZone.zone) {
      const zoneLine = zoneLiteralLine(root, LOCAL_CLOCK_JOB, localClockZone);
      const where = zoneLine === null ? LOCAL_CLOCK_JOB : `${LOCAL_CLOCK_JOB}:${zoneLine}`;
      zoneDisagreements.push(
        `${where} names ${localClockZone} while ${DISPLAY_ZONE_SITE}:${displayZone.line} names ${displayZone.zone}`
      );
    }
  }
  return { files: files.map((f) => path.relative(root, f)), calls, offenders, unresolved, undeclared, overruns, neverFires, displayZone, zoneDisagreements };
};

// The exit code, so the spec can assert that an unreadable cron fails the run
// rather than printing a line nobody gates on.
//
// Every offender this scan reports lives in a job file it opened, so a walk that
// opens none reports none and then prints "every fixed-hour job names its clock"
// about an empty set. The gate for that is the disk, not a number: the files the
// walk read are compared by path against the files on disk for the same glob, so
// a walk that lost a subtree is a mismatch and the names it missed are printed.
// A floor sitting a chosen distance under the real count cannot see a lost
// subtree smaller than that distance: on 58f93505 a walk that skipped
// product-service's two job files still reported 9 files and 14 calls, above the
// 8 and 12 such a floor would ask for.
const report = (root, out = console.log, err = console.error, { requireDisplaySite = false } = {}) => {
  const { files, calls, offenders, unresolved, undeclared, overruns, neverFires, displayZone, zoneDisagreements } =
    scanJobTimezones(root);
  const unread = unreadJobFiles(root, files);
  out(
    `job timezones: ${files.length} job files, ${calls.length} scheduled calls, ${files.length} of ${files.length + unread.length} job files on disk read`
  );
  // Nothing under apps/*/src/jobs at all is the empty scan: every list below is
  // empty because there was nothing to compare, not because every job names its
  // clock.
  const readNothing = files.length === 0 && unread.length === 0;
  if (readNothing) {
    err(
      "job timezones: there are no job files under apps/*/src/jobs on this tree, so the scan read nothing and every list below is empty because there was nothing to read."
    );
  }
  // A walk that lost a subtree is a mismatch against the disk, not a smaller
  // number nobody chose, so the files it did not open are named.
  if (unread.length) {
    err(
      `job timezones: the walk did not read ${unread.length} job file(s) that are on the disk for the same glob, so this scan says nothing about them:`
    );
    for (const file of unread) err(`  ? ${file}`);
  }
  if (offenders.length) {
    err(`${offenders.length} fixed-hour job(s) name no clock:`);
    for (const o of offenders) err(`  ${o}`);
  }
  if (unresolved.length) {
    err(`${unresolved.length} call(s) this scan could not decide, so the check cannot pass:`);
    for (const u of unresolved) err(`  ? ${u}`);
  }
  if (undeclared.length) {
    err(`${undeclared.length} scheduled job(s) declare no maximum gap:`);
    for (const u of undeclared) err(`  ${u}`);
  }
  if (overruns.length) {
    err(`${overruns.length} scheduled job(s) fire further apart than they declare:`);
    for (const o of overruns) err(`  ${o}`);
  }
  if (neverFires.length) {
    err(`${neverFires.length} scheduled job(s) fire fewer than twice inside the window, so nothing holds them to what they declare:`);
    for (const n of neverFires) err(`  ${n}`);
  }
  // A tree that should carry the audit line and does not is a scan that could not compare the two
  // literals, which is not the same as two literals that agree.
  const displayUnread = requireDisplaySite && displayZone.state !== "read";
  if (displayUnread) {
    err(
      displayZone.state === "absent"
        ? `job timezones: ${DISPLAY_ZONE_SITE} is not on this tree, so the zone the audit line prints was not compared to the zone the jobs fire on.`
        : displayZone.state === "unresolved"
          ? `job timezones: ${DISPLAY_ZONE_SITE}:${displayZone.line} names ${displayZone.identifier}, and this tree carries ${displayZone.definitions} definition(s) of it, so the zone the audit line prints was not compared to the zone the jobs fire on.`
          : `job timezones: ${DISPLAY_ZONE_SITE} carries no readable timeZone literal, so the zone the audit line prints was not compared to the zone the jobs fire on.`
    );
  }
  if (zoneDisagreements.length) {
    err(`${zoneDisagreements.length} scheduled call(s) name a different zone from the audit line:`);
    for (const disagreement of zoneDisagreements) err(`  ${disagreement}`);
  }
  if (
    offenders.length ||
    unresolved.length ||
    undeclared.length ||
    overruns.length ||
    neverFires.length ||
    zoneDisagreements.length ||
    displayUnread ||
    readNothing ||
    unread.length
  )
    return 1;
  out(
    displayZone.state === "read"
      ? `every fixed-hour job names its clock, every schedule fires inside the gap it declares, and every zone matches ${DISPLAY_ZONE_SITE} (${displayZone.zone}${displayZone.via ? ` via ${displayZone.via} at ${displayZone.definedAt}` : ""})`
      : "every fixed-hour job names its clock, and every schedule fires inside the gap it declares"
  );
  return 0;
};

module.exports = {
  scanJobTimezones, report, splitArgs, fixedHour, namesAClock, zoneOf, isValidZone, expression, codeOnly, UNRESOLVED,
  displayZoneOf, DISPLAY_ZONE_SITE,
  jobFilesOnDisk, unreadJobFiles,
  declaredGap, gapWalk, parseField, humanGap, DECLARATION, UNIT_MINUTES, WALK_FROM, WALK_TO,
};

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  // The repository root carries the audit line; a fixture tree in the spec does not, and that is
  // the difference this flag records rather than a second glob.
  process.exit(report(root, console.log, console.error, { requireDisplaySite: true }));
}

#!/usr/bin/env node
// A job scheduled at a fixed hour names the clock it means, and the only clock it
// may name here is UTC.
//
// node-cron reads an expression in the process timezone. Nothing in this repo
// pins the container's, so "3am" is whatever the base image happens to be set to,
// and a base-image or host change moves every fixed-hour job without anything
// saying so. That is why a fixed-hour job has to name a clock at all.
//
// Why UTC rather than any zone the process knows: a fixed-hour job here takes its
// claim from cron-lock and keeps it until its TTL runs out, so the TTL has to sit
// under the shortest gap between two of that job's fires. In a zone with daylight
// saving a daily job's consecutive fires are 23 hours apart on the spring-forward
// day - node-cron shifts the fire rather than skipping the missing hour - so a TTL
// set one hour under the nominal gap sits exactly on the real one and the run is
// skipped once a year. UTC has no transitions, so the nominal gap is the real one.
// Minute-level jobs (`*/15 * * * *`, `17 * * * *`) do not care and are not asked
// to name a clock; a step over the hour field (`*/3`) does, because that is
// specific hours a day.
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

// Zero offset at every instant of a year, asked of Intl rather than compared
// against a list of names: "GMT" and "Etc/UTC" are UTC and "Africa/Cairo" is not,
// and a list of names would be a second rule that drifts from the one deciding
// when the job runs. January and July over three years covers both sides of every
// northern and southern transition.
const offsetMinutes = (zone, at) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const value = (type) => Number(parts.find((part) => part.type === type).value);
  const wallClock = Date.UTC(
    value("year"),
    value("month") - 1,
    value("day"),
    value("hour") % 24,
    value("minute"),
    value("second"),
  );
  return Math.round((wallClock - Math.floor(at.getTime() / 1000) * 1000) / 60000);
};

const UTC_PROBES = [2026, 2027, 2028].flatMap((year) => [
  new Date(Date.UTC(year, 0, 15, 12)),
  new Date(Date.UTC(year, 6, 15, 12)),
]);

const isUtcClock = (zone) =>
  isValidZone(zone) && UTC_PROBES.every((at) => offsetMinutes(zone.trim(), at) === 0);

// The scan's rule, one step stricter than the registration guard's: a fixed-hour
// job must name UTC, not merely a zone the process knows. scheduleJob accepts any
// zone Intl knows, so a job on a moving clock boots; the scan is what stops one
// being merged, because a clock that moves is what the claim TTL cannot survive.
const namesUtcClock = (call) => {
  const zone = zoneOf(call);
  return typeof zone === "string" && isUtcClock(zone);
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

const scanJobTimezones = (root) => {
  const files = jobFiles(root);
  const calls = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const re = /scheduleJob\s*\(/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      calls.push({
        file: path.relative(root, file),
        line: text.slice(0, match.index).split("\n").length,
        args: splitArgs(text, text.indexOf("(", match.index)),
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
      return zone === null || !isUtcClock(zone);
    })
    .map((call) => {
      const zone = zoneOf(call);
      const where = `${call.file}:${call.line} ${String(expression(call))}`;
      if (typeof zone !== "string") return where;
      if (!isValidZone(zone)) return `${where} (${zone}): the process does not know this zone`;
      return (
        `${where} (${zone}): a zone with daylight saving moves the hour and shortens the ` +
        'gap between two fires, which a claim TTL is measured against; use "UTC"'
      );
    });
  return { files: files.map((f) => path.relative(root, f)), calls, offenders, unresolved };
};

// The exit code, so the spec can assert that an unreadable cron fails the run
// rather than printing a line nobody gates on.
const report = (root, out = console.log, err = console.error) => {
  const { files, calls, offenders, unresolved } = scanJobTimezones(root);
  out(`job timezones: ${files.length} job files, ${calls.length} scheduled calls`);
  if (offenders.length) {
    err(`${offenders.length} fixed-hour job(s) do not run on UTC:`);
    for (const o of offenders) err(`  ${o}`);
  }
  if (unresolved.length) {
    err(`${unresolved.length} call(s) this scan could not decide, so the check cannot pass:`);
    for (const u of unresolved) err(`  ? ${u}`);
  }
  if (offenders.length || unresolved.length) return 1;
  out("every fixed-hour job names UTC");
  return 0;
};

module.exports = {
  scanJobTimezones, report, splitArgs, fixedHour, namesAClock, namesUtcClock, isUtcClock, offsetMinutes,
  zoneOf, isValidZone, expression, codeOnly, UNRESOLVED,
};

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  process.exit(report(root));
}

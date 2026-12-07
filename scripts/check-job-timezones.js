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
      return zone === null;
    })
    .map((call) => {
      const zone = zoneOf(call);
      return `${call.file}:${call.line} ${String(expression(call))}${typeof zone === "string" ? ` (${zone})` : ""}`;
    });
  return { files: files.map((f) => path.relative(root, f)), calls, offenders, unresolved };
};

// The exit code, so the spec can assert that an unreadable cron fails the run
// rather than printing a line nobody gates on.
// Every offender this scan reports lives in a job file it opened, so a walk that
// opens none reports none and then prints "every fixed-hour job names its clock"
// about an empty set. Measured on 8797c941: 11 job files carrying 19 scheduled
// calls. The floors sit just under those, so deleting a job still passes and a
// walk that stopped finding them does not. Lower them only when the tree has
// genuinely shrunk, and say why in the same commit; never to turn a red run green.
const MIN_JOB_FILES = 8;
const MIN_SCHEDULED_CALLS = 12;

// The floors are the real tree's; a fixture tree states its own, because a
// two-file fixture is not the repo and a floor sized for the repo would only ever
// be lowered to make a fixture pass.
const report = (root, out = console.log, err = console.error, { minJobFiles = MIN_JOB_FILES, minScheduledCalls = MIN_SCHEDULED_CALLS } = {}) => {
  const { files, calls, offenders, unresolved } = scanJobTimezones(root);
  out(`job timezones: ${files.length} job files, ${calls.length} scheduled calls`);
  // Reported with the rest rather than instead of it: a small tree that also has
  // an offender should print both, and only an empty scan has nothing else.
  const underFloor = files.length < minJobFiles || calls.length < minScheduledCalls;
  if (underFloor) {
    err(
      `job timezones: the scan read ${files.length} job file(s) and ${calls.length} scheduled call(s), under the floor of ${minJobFiles} and ${minScheduledCalls}. It found no offender because it opened nothing, not because every job names its clock.`
    );
  }
  if (offenders.length) {
    err(`${offenders.length} fixed-hour job(s) name no clock:`);
    for (const o of offenders) err(`  ${o}`);
  }
  if (unresolved.length) {
    err(`${unresolved.length} call(s) this scan could not decide, so the check cannot pass:`);
    for (const u of unresolved) err(`  ? ${u}`);
  }
  if (offenders.length || unresolved.length || underFloor) return 1;
  out("every fixed-hour job names its clock");
  return 0;
};

module.exports = {
  scanJobTimezones, report, splitArgs, fixedHour, namesAClock, zoneOf, isValidZone, expression, codeOnly, UNRESOLVED,
};

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  process.exit(report(root));
}

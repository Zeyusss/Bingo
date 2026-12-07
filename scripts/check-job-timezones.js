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
const report = (root, out = console.log, err = console.error) => {
  const { files, calls, offenders, unresolved } = scanJobTimezones(root);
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
  if (offenders.length || unresolved.length || readNothing || unread.length) return 1;
  out("every fixed-hour job names its clock");
  return 0;
};

module.exports = {
  scanJobTimezones, report, splitArgs, fixedHour, namesAClock, zoneOf, isValidZone, expression, codeOnly, UNRESOLVED,
  jobFilesOnDisk, unreadJobFiles,
};

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  process.exit(report(root));
}

#!/usr/bin/env node
// Every file that can remove rows calls the database-name guard before it does.
//
// tests/support/test-database.js refuses a database whose name does not carry the word
// test. The guard only protects a caller that calls it, and a guard that is itself
// unguarded is the joke this repository has been telling all night: a suite or a script
// added next month that picks its own database and empties it would be outside the rule.
//
// What this checks, over tests/ and scripts/:
//
//   1. every file that drops a collection, empties one with a raw delete-all, deletes by
//      query with a raw command, or calls deleteMany, contains a call to assertTestDatabase;
//   2. every file that assigns process.env.DATABASE_URL a literal URL does too, because a
//      file that names a database itself is outside the hook's reach even when it never
//      clears anything;
//   3. the jest hook that covers the suites which take whatever MONGO_TEST_URL says is wired
//      into jest.integration.config.js, since a hook nobody registered protects nothing.
//
// Comments and string literals are blanked before matching. Two readers already learned
// why: a spec explaining `deleteMany` in prose is not a delete, and this repository's own
// count-guard script mentions the call in an example string.
//
// It fails closed: reading no files, or finding no clearing file at all, is a failure rather
// than a pass, because a walk that read nothing answers nothing.
const fs = require("fs");
const path = require("path");
const { stripComments } = require("./lib/strip-comments");
const { TEST_DATABASE_MARKER, databaseNameOf, databaseUrlsIn } = require("../tests/support/test-database");

const root = path.resolve(__dirname, "..");

/** Source with comments and string contents blanked, so only code is matched. */
const codeOf = (source) => {
  const withoutComments = stripComments(source);
  const out = withoutComments.split("");
  let quote = null;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const char = withoutComments[i];
    if (quote) {
      if (char === "\\") {
        out[i] = " ";
        if (i + 1 < out.length) out[i + 1] = " ";
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      out[i] = " ";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      out[i] = " ";
    }
  }
  return out.join("");
};

const CLEARS = [
  /\$runCommandRaw\(\{\s*drop\s*:/,
  /\$runCommandRaw\(\{\s*delete\s*:/,
  // deleteMany followed by a newline before its paren is the same call, and it was missed.
  /\.deleteMany\s*\(/,
  /dropDatabase/,
];
// A $runCommandRaw can carry its command as a quoted key, and blanking string contents turns
// `{ "drop": "orders" }` into `{      :        }`, so the word is gone before the match above
// can see it. This reads the same source with comments stripped and strings kept, and looks for
// the command word inside the call's first object.
const CLEARS_IN_QUOTED_COMMAND = [/\$runCommandRaw\(\s*\{[^}]*["']?(?:drop|delete)["']?\s*:/];
const NAMES_A_DATABASE = [
  /process\.env\.DATABASE_URL\s*=\s*["'`]?\s*mongodb/,
  // A defaulted assignment names a database too: `= process.env.DATABASE_URL ?? "mongodb..."`.
  // The bare form above matches only a literal on the right, so a suite that starts its own
  // server and falls back to a literal read as naming none - which is exactly the file this rule
  // was widened for.
  /process\.env\.DATABASE_URL\s*=\s*process\.env\.DATABASE_URL\s*\?\?\s*["'`]\s*mongodb/,
];
const CALLS_THE_GUARD = /assertTestDatabase\(/;

const walk = (dir) =>
  fs
    .readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(rel);
      return /\.(ts|mjs|js)$/.test(entry.name) ? [rel] : [];
    });

const files = [...walk("tests"), ...walk("scripts")].filter(
  (file) => !file.startsWith(path.join("scripts", "check-test-database-guard")),
);

// The unit suite opens no database: jest.unit.config.js has no replica set and no
// MONGO_TEST_URL, and a unit spec that calls deleteMany is calling a double. Those files are
// exempt by rule rather than by list, and they are printed so the exemption is visible.
const exemptFromUnitSuite = (file) => file.startsWith(path.join("tests", "unit"));

const clearing = [];
const naming = [];
const violations = [];
const exempt = [];

for (const file of files) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  // Two readings: the clears are matched in code with strings blanked, because a spec that
  // explains deleteMany in prose is not a delete; naming a database needs the string itself,
  // because the URL is the string.
  const code = codeOf(source);
  const withoutComments = stripComments(source);
  const clears =
    CLEARS.some((pattern) => pattern.test(code)) ||
    CLEARS_IN_QUOTED_COMMAND.some((pattern) => pattern.test(withoutComments));
  const namesOne = NAMES_A_DATABASE.some((pattern) => pattern.test(withoutComments));
  if (clears || namesOne) {
    if (exemptFromUnitSuite(file)) {
      exempt.push(file);
    } else {
      if (clears) clearing.push(file);
      if (namesOne) naming.push(file);
      if (!CALLS_THE_GUARD.test(code)) violations.push(file);
    }
  }
}

// The workflows name databases too, and a guard that refuses a name its own CI sets turns both
// gating suites red. This reads every URL a workflow hands the stack or the suite and holds it
// to the same marker, so the rename and the guard cannot drift apart again.
const workflowDatabases = () => {
  const dir = path.join(root, ".github", "workflows");
  const found = [];
  for (const entry of fs.readdirSync(dir)) {
    if (!/\.ya?ml$/.test(entry)) continue;
    const file = path.join(".github", "workflows", entry);
    let source;
    try {
      source = fs.readFileSync(path.join(dir, entry), "utf8");
    } catch (error) {
      // A workflow this cannot read is a database name it cannot check, which is not a pass.
      found.push({ file, url: "", unreadable: error && error.message ? error.message : String(error) });
      continue;
    }
    for (const url of databaseUrlsIn(source)) found.push({ file, url });
  }
  return found;
};

// The harness names the database it creates, and a name the guard refuses is a suite that
// cannot start: bingo_test is the constant in scripts/integration-with-mongo.js.
const harnessDatabase = () => {
  const source = fs.readFileSync(path.join(root, "scripts", "integration-with-mongo.js"), "utf8");
  const match = /const DATABASE = "([^"]+)"/.exec(source);
  return match ? match[1] : "";
};

const workflowNames = workflowDatabases();
const refusedWorkflow = workflowNames.filter((entry) => {
  if (entry.unreadable) return true;
  const name = databaseNameOf(entry.url);
  return !name || !TEST_DATABASE_MARKER.test(name);
});
const harnessName = harnessDatabase();
const harnessRefused = !harnessName || !TEST_DATABASE_MARKER.test(harnessName);

const jestConfig = fs.readFileSync(path.join(root, "jest.integration.config.js"), "utf8");
const hookWired =
  jestConfig.includes("tests/support/test-database-guard.ts") &&
  fs.existsSync(path.join(root, "tests/support/test-database-guard.ts"));

const summary =
  `test database guard: ${clearing.length} file(s) clear data and call the guard, ` +
  `${naming.length} name a database themselves and call it, ` +
  `${exempt.length} exempt because the unit suite opens no database (${exempt.join(", ") || "none"}), ` +
  `${workflowNames.length} workflow database name(s) pass the marker, harness "${harnessName}", ` +
  `hook ${hookWired ? "wired" : "NOT WIRED"}`;

if (files.length === 0) {
  console.error("test database guard: the walk read no files, which answers nothing");
  process.exit(2);
}
if (clearing.length === 0) {
  console.error("test database guard: no clearing file was found, which is not a pass");
  process.exit(2);
}
if (refusedWorkflow.length > 0) {
  for (const entry of refusedWorkflow) {
    const what = entry.unreadable
      ? `cannot be read (${entry.unreadable}), so its database names cannot be checked`
      : `sets a database the guard refuses: ${entry.url}`;
    console.error(`test database guard: ${entry.file} ${what}`);
  }
  console.error("test database guard: rename the database in the workflow so its name says it is a test database; do not widen the marker");
  process.exit(1);
}
if (harnessRefused) {
  console.error(`test database guard: scripts/integration-with-mongo.js creates "${harnessName}", which the guard refuses`);
  process.exit(1);
}
if (!hookWired) {
  console.error("test database guard: the ambient hook is not wired into jest.integration.config.js, so a suite pointed at a live database is unguarded");
  process.exit(1);
}
if (violations.length > 0) {
  for (const file of violations) {
    console.error(`test database guard: ${file} can remove rows or names a database itself without calling assertTestDatabase`);
  }
  console.error("test database guard: require it from tests/support/test-database.js and call it before the first clear");
  process.exit(1);
}

console.log(summary);

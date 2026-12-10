#!/usr/bin/env node
// The read that feeds the destination freeze, and the freeze itself, are one change.
//
// Row 1133 widened `destinationEditRefusal` so that a withdrawal in a state nobody has
// classified freezes the destination instead of leaving it editable - and the change was
// inert, because its only caller fetched withdrawals with `status: { in: ["pending",
// "approved"] }`. A row in an unrecognised state was never returned, so it never reached
// the predicate. The unit test fed the predicate directly and passed, which is what a
// predicate test can prove: that the rule refuses, never that the rule is given the row.
//
// The two now share `unfinishedWithdrawalsWhere`. This guard keeps them sharing it: a read
// of withdrawal_requests anywhere in the order service that filters on status without naming
// that builder is a violation unless an entry below declares it, with the reason it is
// deferred. The reason itself lives at the read, as a comment; the entry here counts it. A read by id is out of scope: it asks "what is this row", not "which rows are
// open", so it has no status set to get wrong.
//
// Exemptions are declared and counted, not blanket. Each entry names how many reads it
// exempts, and the run fails when an allow-listed file holds more exempt reads than the
// entry declares, or fewer. That rule exists because the first version of this guard keyed
// its exemptions by file, so allow-listing a file for two caps sums quietly exempted every
// other read in it - including an admin queue read that builds its status set inline. An
// exemption that grows without anyone deciding to grow it is the defect this file exists to
// find, one level up.
//
// Fail closed. It walks the controller directory and compares the files it read against the
// files on disk; a walk that read nothing is a violation rather than a clean run, because
// every finding it could report lives in a file it opened.
//
// Run: node scripts/check-withdrawal-freeze-read.js [--json]
const fs = require("node:fs");
const path = require("node:path");
const { stripComments } = require("./lib/strip-comments");

const ROOT = path.resolve(__dirname, "..");
// The walk covers the whole order service, not only its controllers. It used to be the controller
// directory, and `d22ab854` moved the per-recipient caps sum into apps/order-service/src/utils - so
// the guard that exists to find exempt reads of withdrawal_requests was blind on a path holding
// exactly that class of read. The manifest carried this widening as something row 1207 and row 1208
// would bring; the four reads below are declared exemptions to 1207 rather than the fix itself,
// because the fix is the complement set across all seven call sites.
const SCOPE = "apps/order-service/src";
const BUILDER = "unfinishedWithdrawalsWhere(";
const READ = /withdrawal_requests\s*\.\s*(findMany|findFirst|findUnique|count|aggregate)\s*\(/g;

const W = "apps/order-service/src/controllers/order";

// Reads that filter on status without the shared builder, each declared with the number of
// reads it covers and the reason it is deferred rather than fixed here. No entry may say the
// question is different when it is the same one deferred: COUNTED_TOWARD_CAPS is
// [pending, approved], so an unclassified state falls outside it and the row silently reads
// as not there - the site-3 shape on the same column.
const ALLOW = [
  {
    match: `${W}/withdrawals.ts:455`,
    exempts: 1,
    reason:
      "the admin queue builds its set inline (paid ? \"paid\" : in [pending, approved]), so a withdrawal in a state nobody has classified appears in neither the waiting queue nor the paid history - money committed and invisible to every operator. This is the one exemption here that is a live defect rather than a deferred class question. Deferred to row 1208, which also has to change tests/unit/admin-withdrawal-queue-paid-scope.spec.ts:94, because that spec asserts the two-state set and a fix that leaves it alone reads as a regression against a green test",
  },
  {
    match: `${W}/withdrawals.ts`,
    exempts: 1,
    reason:
      "the per-shop sum the request route subtracts before it offers a figure. Same class as the freeze, not a different question: it sums COUNTED_TOWARD_CAPS, so a value nobody has classified is not counted and the figure reads too high. Deferred to row 1207 because the safe default is the complement, and it moves the available figure across seven call sites, which needs its own row and its own tests. This entry declared 2 until row 1334: the per-recipient sum it also covered moved to apps/order-service/src/utils/withdrawal-caps.ts, outside the directory this guard walks, so that read - which builds OPEN_CAP_STATUSES and SETTLED_CAP_STATUSES inline - is now watched by nothing here, and the count above it has to say 1 rather than keep a number the entry no longer covers",
  },
  {
    match: `${W}/cases.ts`,
    exempts: 1,
    reason:
      "the wallet caps subtraction. Same class as the freeze, not a different question: it sums COUNTED_TOWARD_CAPS, so a state nobody has classified is not subtracted and the balance offered is too high. Deferred to row 1207 with the other caps reads, because the safe complement moves the available figure the seller sees",
  },
  {
    match: `${W}/wallet.ts`,
    exempts: 1,
    reason:
      "the wallet caps subtraction on the same COUNTED_TOWARD_CAPS list the request route enforces. Same class as the freeze: an unclassified state is not subtracted, so the figure is too high. Deferred to row 1207, which moves the complement across all seven call sites at once",
  },
  // The four caps reads outside the controllers, which the walk could not see until it widened.
  // Each is exact `file:line`, never the file: a file-level entry exempts every other read in it,
  // and these four files are where the next caps read will land. The reason for each is a comment
  // at the read, because that is where the next person meets the set.
  {
    match: "apps/order-service/src/utils/shop-wallet-figures.ts:33",
    exempts: 1,
    reason: "the admin's per-shop available figure; reason at the read",
  },
  {
    match: "apps/order-service/src/utils/withdrawal-caps.ts:78",
    exempts: 1,
    reason: "the recipient's day and month cap sum, the one that moved out of withdrawals.ts; reason at the read",
  },
  {
    match: "apps/order-service/src/utils/withdrawal-commit.ts:139",
    exempts: 1,
    reason:
      "the in-transaction read the cap is enforced on - the one that lets a write through rather than misreporting a figure; reason at the read",
  },
  {
    match: "apps/order-service/src/utils/withdrawal-decide.ts:156",
    exempts: 1,
    reason: "the payout's own balance read inside its transaction; reason at the read",
  },
];

const filesUnder = (dir, root = ROOT) => {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(rel, root));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts")) out.push(rel);
  }
  return out;
};

// The argument text of the call whose "(" is at `openIndex`, by matching brackets. A string
// literal is skipped so a paren inside a message cannot end the argument early.
const argumentOf = (source, openIndex) => {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  return source.slice(openIndex + 1);
};

// The status set a read filters on lives in its `where`, not in its `select`: a read by id
// that selects `status` is still a read by id, and counting it as a status read would put a
// number in an entry that says nothing true about it.
const whereText = (args) => {
  const at = /\bwhere\s*:/.exec(args);
  if (!at) return "";
  let i = at.index + at[0].length;
  while (i < args.length && /\s/.test(args[i])) i += 1;
  if (args[i] !== "{") return args.slice(i, i + 200);
  let depth = 0;
  let quote = null;
  for (let j = i; j < args.length; j += 1) {
    const ch = args[j];
    if (quote) {
      if (ch === "\\") j += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return args.slice(i, j + 1);
    }
  }
  return args.slice(i);
};

const findCalls = (file, source) => {
  const code = stripComments(source);
  const calls = [];
  READ.lastIndex = 0;
  let match;
  while ((match = READ.exec(code)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const args = argumentOf(code, openIndex);
    calls.push({
      file,
      operation: match[1],
      line: code.slice(0, match.index).split("\n").length,
      usesBuilder: args.includes(BUILDER),
      // A read by id asks "what is this row", not "which rows are open": no status set to
      // get wrong, so it is out of scope.
      filtersStatus: /\bstatus\b/.test(whereText(args)),
      args,
    });
  }
  return calls;
};

const entryFor = (call, allow) => {
  const exact = allow.find((entry) => entry.match === `${call.file}:${call.line}`);
  if (exact) return exact;
  return allow.find((entry) => entry.match === call.file) || null;
};

const scan = (root = ROOT, allow = ALLOW) => {
  const files = filesUnder(SCOPE, root);
  const problems = [];
  if (files.length === 0) {
    return { files, calls: [], violations: [{ file: SCOPE, line: 0, why: `read no files under ${SCOPE}` }], problems };
  }
  const calls = files.flatMap((file) => findCalls(file, fs.readFileSync(path.join(root, file), "utf8")));
  if (calls.length === 0) {
    return {
      files,
      calls,
      violations: [{ file: SCOPE, line: 0, why: "found no read of withdrawal_requests at all, so there is nothing to compare" }],
      problems,
    };
  }
  // An entry only applies to the tree being scanned: a fixture walk must not inherit the
  // real allow-list, and an entry whose file has gone is still checked when this is the
  // real tree, because that is where a stale exemption would live.
  const declared = allow.filter(
    (entry) => root === ROOT || files.includes(entry.match.split(":")[0]),
  );
  const exempt = calls.filter((call) => call.filtersStatus && !call.usesBuilder);
  const violations = exempt
    .filter((call) => entryFor(call, declared) === null)
    .map((call) => ({
      file: call.file,
      line: call.line,
      why: `reads withdrawal_requests.${call.operation} with a status filter and no ${BUILDER.slice(0, -1)}: a status set built here cannot see a state nobody has classified`,
    }));

  // Declared, not blanket: every entry must cover exactly the reads it says it covers.
  for (const entry of declared) {
    const covered = exempt.filter((call) => entryFor(call, declared) === entry);
    if (covered.length !== entry.exempts) {
      violations.push({
        file: entry.match,
        line: 0,
        why: `entry declares ${entry.exempts} exempt read(s) and covers ${covered.length}${covered.length ? ` (line ${covered.map((call) => call.line).join(", ")})` : ""}: an exemption that grows or shrinks silently is the defect this guard exists to find`,
      });
    }
  }
  return { files, calls, violations, problems };
};

const report = (result, { json = false } = {}) => {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const exempt = result.calls.filter((call) => call.filtersStatus && !call.usesBuilder).length;
    process.stdout.write(
      `withdrawal freeze read: ${result.files.length} file(s) read, ${result.calls.length} read(s) of withdrawal_requests, ${exempt} exempt read(s) declared in ${ALLOW.length} entr(ies)\n`,
    );
    for (const call of result.calls) {
      const kind = call.usesBuilder ? "shared builder" : call.filtersStatus ? "own status set" : "by id, out of scope";
      process.stdout.write(`  ${kind.padEnd(20)} ${call.file}:${call.line}\n`);
    }
    for (const violation of result.violations) {
      process.stdout.write(`  UNLISTED  ${violation.file}:${violation.line}  ${violation.why}\n`);
    }
    process.stdout.write(result.violations.length === 0 ? "ok\n" : "FAILED\n");
  }
  return result.violations.length === 0 ? 0 : 1;
};

if (require.main === module) {
  process.exit(report(scan(), { json: process.argv.slice(2).includes("--json") }));
}

module.exports = { scan, findCalls, report, argumentOf, entryFor, ALLOW, SCOPE };

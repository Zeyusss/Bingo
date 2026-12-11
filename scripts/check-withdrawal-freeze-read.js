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
// of withdrawal_requests under the order controllers that filters on status without naming
// that builder is a violation unless an entry below declares it, with the reason it is
// deferred. A read by id is out of scope: it asks "what is this row", not "which rows are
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
// Fail closed, and say what that means rather than implying more. It walks every directory
// under apps/order-service/src. A walk that read no files, or found no read to compare, is a
// violation rather than a clean run, and a file it cannot read throws. The walk and the disk
// listing are the same list by construction - there is no separate index of "files that should
// have been read" to compare against - so what is checked about coverage is narrower and exact:
// every file under the scope that the walk did not read must be a spec, and anything else is
// reported by name. That is what would catch a read written in another extension, which is the
// one way a file here could be invisible while the run stays green.
//
// The walk covers the whole service, not one directory, because the caps sums this guard exists
// to watch are no longer only in the controllers. #1334's ceiling commit d22ab854 moved the
// per-recipient sum into apps/order-service/src/utils/withdrawal-caps.ts, where a controller-only
// walk could not see it. The four it newly reached - shop-wallet-figures.ts, withdrawal-caps.ts,
// withdrawal-commit.ts and withdrawal-decide.ts - are the class this file was written for, and
// three of them are on the path a payout takes.
//
// Run: node scripts/check-withdrawal-freeze-read.js [--json]
const fs = require("node:fs");
const path = require("node:path");
const { stripComments } = require("./lib/strip-comments");

const ROOT = path.resolve(__dirname, "..");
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
    match: `${W}/withdrawals.ts:490`,
    exempts: 1,
    reason:
      "the admin queue builds its set inline (paid ? \"paid\" : in [pending, approved]), so a withdrawal in a state nobody has classified appears in neither the waiting queue nor the paid history - money committed and invisible to every operator. This is the one exemption here that is a live defect rather than a deferred class question. Deferred to row 1208, which also has to change tests/unit/admin-withdrawal-queue-paid-scope.spec.ts:94, because that spec asserts the two-state set and a fix that leaves it alone reads as a regression against a green test",
  },
  {
    match: `${W}/withdrawals.ts:589`,
    exempts: 1,
    reason:
      "the retired-rail count the admin queue prints beside the list: how many waiting requests sit on a rail we no longer pay on, counted over the whole queue rather than the page, because the rows it counts are the ones the screen was not given. It carries the queue's own set rather than the builder on purpose. A badge that counted the complement of FINISHED_WITHDRAWAL_STATES would say three over a list that can show one, because the list it sits above is the read at line 490 and that read is still the row 1208 defect. Guarding this read alone would make the badge disagree with the list it labels; row 1208 moves both onto the builder in one change, which is why this is deferred to it rather than fixed here",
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
    match: "apps/order-service/src/utils/shop-wallet-figures.ts:28",
    exempts: 1,
    reason:
      "the admin row's figure for what a shop still holds: it sums COUNTED_TOWARD_CAPS, so a request in a state nobody has classified is not subtracted and the admin reads a balance the seller cannot ask for. Same class as the freeze and the same list, deferred to row 1207 with the other caps reads because the safe complement moves a figure a person reads on a screen",
  },
  {
    match: "apps/order-service/src/utils/withdrawal-caps.ts:73",
    exempts: 1,
    reason:
      "the per-recipient sum the request route refuses on, and the read row 1334 moved out of withdrawals.ts: it builds OPEN_CAP_STATUSES and SETTLED_CAP_STATUSES inline, so a state nobody has classified is counted on neither clock and the recipient's ceiling reads low. This is the read that made this row necessary: the guard walked one directory and could not see it. Deferred to row 1207 with the other caps sums, because the complement has to move across all seven call sites at once",
  },
  {
    match: "apps/order-service/src/utils/withdrawal-commit.ts:134",
    exempts: 1,
    reason:
      "the pending total the commit re-reads inside its own transaction, which is where the cap is actually enforced: it sums COUNTED_TOWARD_CAPS, so a request in an unclassified state is not in the total and a second payout can be committed against money already spoken for. Deferred to row 1207 rather than fixed here for the same reason as the others - one change moves the complement everywhere it is summed",
  },
  {
    match: "apps/order-service/src/utils/withdrawal-decide.ts:174",
    exempts: 1,
    reason:
      "the shop's pending rows read through the decision's transaction before it pays: COUNTED_TOWARD_CAPS again, so an unclassified request is invisible to the affordability question and the payout is priced against a total that is missing it. Deferred to row 1207, which owns the complement for every caps sum",
  },
  {
    match: `${W}/wallet.ts`,
    exempts: 1,
    reason:
      "the wallet caps subtraction on the same COUNTED_TOWARD_CAPS list the request route enforces. Same class as the freeze: an unclassified state is not subtracted, so the figure is too high. Deferred to row 1207, which moves the complement across all seven call sites at once",
  },
];

// The walk returns both halves: the files it reads, and the files it did not. The second half
// is what makes the coverage claim above checkable rather than asserted - a file that is not a
// .ts product file is either a spec, which is deliberately out of scope, or something the guard
// cannot see into, which scan reports by name.
const walkScope = (dir, root = ROOT) => {
  const read = [];
  const skipped = [];
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = walkScope(rel, root);
      read.push(...inner.read);
      skipped.push(...inner.skipped);
    } else if (entry.name.endsWith(".spec.ts")) skipped.push(rel);
    else if (entry.name.endsWith(".ts")) read.push(rel);
    else skipped.push(rel);
  }
  return { read, skipped };
};

const filesUnder = (dir, root = ROOT) => walkScope(dir, root).read;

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
  const { read: files, skipped } = walkScope(SCOPE, root);
  const problems = [];
  // A file under the scope the walk could not read into: a spec is deliberate, anything else is
  // a place a read of withdrawal_requests could sit while this run says clean. Collected before
  // the early returns below, so a tree that also fails to produce a read still names it.
  const unseen = skipped
    .filter((file) => !file.endsWith(".spec.ts"))
    .map((file) => ({
      file,
      line: 0,
      why: `this file sits under ${SCOPE} and the walk does not read it: only .ts product files are read, so a read of withdrawal_requests here would be invisible to this guard`,
    }));
  if (files.length === 0) {
    return { files, calls: [], violations: [...unseen, { file: SCOPE, line: 0, why: `read no files under ${SCOPE}` }], problems };
  }
  const calls = files.flatMap((file) => findCalls(file, fs.readFileSync(path.join(root, file), "utf8")));
  if (calls.length === 0) {
    return {
      files,
      calls,
      violations: [
        ...unseen,
        { file: SCOPE, line: 0, why: "found no read of withdrawal_requests at all, so there is nothing to compare" },
      ],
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
  return { files, calls, violations: [...violations, ...unseen], problems };
};

const report = (result, { json = false } = {}) => {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const exempt = result.calls.filter((call) => call.filtersStatus && !call.usesBuilder).length;
    // Two numbers, and they are not the same one. `exempt` counts the reads that actually
    // need an entry; `declared` sums what the entries promise. They agree on a green run and
    // disagree on a red one, which is exactly when a reader needs to see which is which: the
    // first version of this line called the count of reads "declared", so a red that was one
    // entry covering three reads read as a missing entry.
    const declared = ALLOW.reduce((total, entry) => total + entry.exempts, 0);
    process.stdout.write(
      `withdrawal freeze read: ${result.files.length} file(s) read, ${result.calls.length} read(s) of withdrawal_requests, ${exempt} exempt read(s) found against ${declared} declared in ${ALLOW.length} entr(ies)\n`,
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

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
// Two things a green run does not mean, said here so it is not read as more than it is. The walk
// reads apps/order-service/src and nothing else. That covers the table as it stands - no product
// source outside order-service reads withdrawal_requests, only three integration specs, and those
// are fixture setup rather than a path a request takes - but it is a boundary, not a property of
// the table: a payout or admin path added to another app would sit outside this walk and outside
// this guard. And the question "does this read filter on status" is answered by looking for the
// literal word `status` in the where text, so a where handed over as a variable -
// `where: openWhere`, `where: { ...openWhere }` - classifies as a read by id and stays green.
// All 24 reads in the service build their where inline today, so that is a limit rather than a live
// hole; the shape is pinned in tests/unit/withdrawal-freeze-read.spec.ts, which reds when someone
// closes it. Closing it means resolving the identifier to its declaration, which is a different
// kind of check rather than a wider regex.
//
// Exemptions are declared and counted, not blanket. Each entry names the read it exempts -
// the file, the enclosing function, the operation and the status clause - and how many reads
// it covers, and the run fails when an entry covers more than it declares or fewer. The key
// used to be a line number, and that was a bookkeeping defect with a body count: #1773, #1777
// and #1805 each inserted lines above an exempted read, the entry then pointed at nothing, and
// a correct change went red over a manifest nobody had touched. A key that names the read
// survives a line moving and stops matching when the read itself changes. That rule exists because the first version of this guard keyed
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
// to watch are no longer only in the controllers. #1334 moved the per-recipient sum into
// apps/order-service/src/utils/withdrawal-caps.ts, where a controller-only walk could not see it -
// in that pull request's own commit 5ff6eeafb, not in its ceiling commit d22ab854, which
// touched withdrawals.ts and the seller page.
// The four it newly reached - shop-wallet-figures.ts, withdrawal-caps.ts,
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
// Reads that filter on status without the shared builder, each declared with the number of
// reads it covers and the reason it is deferred rather than fixed here. No entry may say the
// question is different when it is the same one deferred: COUNTED_TOWARD_CAPS is
// [pending, approved], so an unclassified state falls outside it and the row silently reads
// as not there - the site-3 shape on the same column.
//
// An entry names the READ, not a position. The key is the file, the enclosing function, the
// operation and the status clause as written, and all four must match: a line number was the
// old key and it was the reason three cuts were blocked by bookkeeping - #1773, #1777 and
// #1805 each inserted lines above an exempted read, the entry then pointed at nothing, and a
// correct change went red on a manifest nobody had touched. A moved line keeps matching now,
// because the line is not part of the key, and a replaced read stops matching, because the
// operation or the status clause changes with it. The status clause is normalised to single
// spaces and cut at 70 characters, which is enough to tell these reads apart and short enough
// to read in the entry.
const ALLOW = [
  {
    file: "apps/order-service/src/controllers/order/withdrawals.ts",
    fn: "adminWithdrawalQueue",
    operation: "findMany",
    status: "status: \"paid\" } : { status: { in: [\"pending\", \"approved\"] }",
    exempts: 1,
    reason:
      "the admin queue builds its set inline (paid ? \"paid\" : in [pending, approved]), so a withdrawal in a state nobody has classified appears in neither the waiting queue nor the paid history - money committed and invisible to every operator. This is the one exemption here that is a live defect rather than a deferred class question. Deferred to row 1208, which also has to change tests/unit/admin-withdrawal-queue-paid-scope.spec.ts:94, because that spec asserts the two-state set and a fix that leaves it alone reads as a regression against a green test",
  },
  {
    file: "apps/order-service/src/controllers/order/withdrawals.ts",
    fn: "adminWithdrawalQueue",
    operation: "count",
    status: "status: { in: [\"pending\", \"approved\"] }, methodType: { in: [...RETIRED",
    exempts: 1,
    reason:
      "the retired-rail count the admin queue prints beside the list: how many waiting requests sit on a rail we no longer pay on, counted over the whole queue rather than the page, because the rows it counts are the ones the screen was not given. It carries the queue's own set rather than the builder on purpose. A badge that counted the complement of FINISHED_WITHDRAWAL_STATES would say three over a list that can show one, because the list it sits above is the read at line 490 and that read is still the row 1208 defect. Guarding this read alone would make the badge disagree with the list it labels; row 1208 moves both onto the builder in one change, which is why this is deferred to it rather than fixed here",
  },
  {
    file: "apps/order-service/src/controllers/order/withdrawals.ts",
    fn: "requestWithdrawal",
    operation: "findMany",
    status: "status: { in: [...COUNTED_TOWARD_CAPS] } }",
    exempts: 1,
    reason:
      "the per-shop sum the request route subtracts before it offers a figure. Same class as the freeze, not a different question: it sums COUNTED_TOWARD_CAPS, so a value nobody has classified is not counted and the figure reads too high. Deferred to row 1207 because the safe default is the complement, and it moves the available figure across seven call sites, which needs its own row and its own tests. This entry declared 2 until the per-recipient sum it also covered moved to apps/order-service/src/utils/withdrawal-caps.ts, outside the directory this guard walks, so that read - which builds OPEN_CAP_STATUSES and SETTLED_CAP_STATUSES inline - is now watched by nothing here, and the count above it has to say 1 rather than keep a number the entry no longer covers",
  },
  {
    file: "apps/order-service/src/controllers/order/cases.ts",
    fn: "reopenRefusalOf",
    operation: "findMany",
    status: "status: { in: [...COUNTED_TOWARD_CAPS] } }",
    exempts: 1,
    reason:
      "the wallet caps subtraction. Same class as the freeze, not a different question: it sums COUNTED_TOWARD_CAPS, so a state nobody has classified is not subtracted and the balance offered is too high. Deferred to row 1207 with the other caps reads, because the safe complement moves the available figure the seller sees",
  },
  {
    file: "apps/order-service/src/utils/shop-wallet-figures.ts",
    fn: "shopWalletFigures",
    operation: "findMany",
    status: "status: { in: [...COUNTED_TOWARD_CAPS] } }",
    exempts: 1,
    reason:
      "the admin row's figure for what a shop still holds: it sums COUNTED_TOWARD_CAPS, so a request in a state nobody has classified is not subtracted and the admin reads a balance the seller cannot ask for. Same class as the freeze and the same list, deferred to row 1207 with the other caps reads because the safe complement moves a figure a person reads on a screen",
  },
  {
    file: "apps/order-service/src/utils/withdrawal-caps.ts",
    fn: "sumCountedTowardCaps",
    operation: "findMany",
    status: "status: { in: [...OPEN_CAP_STATUSES] }, requestedAt: { gte: since } },",
    exempts: 1,
    reason:
      "the per-recipient sum the request route refuses on, and the read that moved out of withdrawals.ts: it builds OPEN_CAP_STATUSES and SETTLED_CAP_STATUSES inline, so a state nobody has classified is counted on neither clock and the recipient's ceiling reads low. This is the read that made this row necessary: the guard walked one directory and could not see it. Deferred to row 1207 with the other caps sums, because the complement has to move across all seven call sites at once",
  },
  {
    file: "apps/order-service/src/utils/withdrawal-commit.ts",
    fn: "pendingMinorFor",
    operation: "findMany",
    status: "status: { in: [...COUNTED_TOWARD_CAPS] } }",
    exempts: 1,
    reason:
      "the pending total the commit re-reads inside its own transaction, which is where the cap is actually enforced: it sums COUNTED_TOWARD_CAPS, so a request in an unclassified state is not in the total and a second payout can be committed against money already spoken for. Deferred to row 1207 rather than fixed here for the same reason as the others - one change moves the complement everywhere it is summed",
  },
  {
    file: "apps/order-service/src/utils/withdrawal-decide.ts",
    fn: "payOnce",
    operation: "findMany",
    status: "status: { in: [...COUNTED_TOWARD_CAPS] } }",
    exempts: 1,
    reason:
      "the shop's pending rows read through the decision's transaction before it pays: COUNTED_TOWARD_CAPS again, so an unclassified request is invisible to the affordability question and the payout is priced against a total that is missing it. Deferred to row 1207, which owns the complement for every caps sum",
  },
  {
    file: "apps/order-service/src/controllers/order/wallet.ts",
    fn: "getSellerWallet",
    operation: "findMany",
    status: "status: { in: [...COUNTED_TOWARD_CAPS] } }",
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

// The function a read sits inside, found by walking the braces and naming each block from the
// text just before its "(". This is half the key: it is what stops a read that moves to another
// function from keeping its exemption. A block with no nameable header contributes null and the
// search falls outwards, which is what an anonymous callback should do.
const FN_HEADER =
  /(?:^|[\s;}])(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|(?:^|[\s;}])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/g;

const enclosingName = (code, index) => {
  const stack = [];
  for (let i = 0; i < index; i += 1) {
    const ch = code[i];
    if (ch === "{") {
      const window = code.slice(Math.max(0, i - 400), i);
      FN_HEADER.lastIndex = 0;
      let match;
      let last = null;
      while ((match = FN_HEADER.exec(window)) !== null) last = match;
      stack.push(last ? last[1] || last[2] : null);
    } else if (ch === "}") {
      stack.pop();
    }
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i]) return stack[i];
  return "";
};

// The status clause of the read's where, normalised and cut. The second half of the key: it is
// what a replacement read changes, so a read swapped for a narrower one on the same line stops
// matching instead of inheriting the exemption. It stops before `select`, `orderBy` and the
// rest, because those describe what the read returns rather than which rows it asks for, and a
// change to them is not a change to the question this guard is about.
const STATUS_STOP = /\b(select|orderBy|include|take|skip|distinct)\b/;
const statusShape = (args) => {
  const where = whereText(args);
  if (!where) return "";
  const at = /\bstatus\b/.exec(where);
  if (!at) return "";
  let clause = where.slice(at.index);
  const stop = STATUS_STOP.exec(clause);
  if (stop && stop.index > 0) clause = clause.slice(0, stop.index);
  return clause.replace(/\s+/g, " ").trim().replace(/,\s*$/, "").slice(0, 70).trim();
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
      fn: enclosingName(code, match.index),
      status: statusShape(args),
      usesBuilder: args.includes(BUILDER),
      // A read by id asks "what is this row", not "which rows are open": no status set to
      // get wrong, so it is out of scope.
      filtersStatus: /\bstatus\b/.test(whereText(args)),
      args,
    });
  }
  return calls;
};

// An entry applies to a read when all four parts of the key agree. Nothing here reads a line
// number, which is the point of the re-key: a read that moves keeps its exemption and a read
// that is replaced loses it.
const entryFor = (call, allow) =>
  allow.find(
    (entry) =>
      entry.file === call.file &&
      entry.fn === call.fn &&
      entry.operation === call.operation &&
      entry.status === call.status,
  ) || null;

const keyOf = (call) =>
  `${call.file} ${call.fn || "(top level)"} ${call.operation} ${call.status}`;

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
  const declared = allow.filter((entry) => root === ROOT || files.includes(entry.file));
  const exempt = calls.filter((call) => call.filtersStatus && !call.usesBuilder);
  const violations = exempt
    .filter((call) => entryFor(call, declared) === null)
    .map((call) => ({
      file: call.file,
      line: call.line,
      why: `reads withdrawal_requests.${call.operation} with a status filter and no ${BUILDER.slice(0, -1)}: a status set built here cannot see a state nobody has classified. Its key is ${keyOf(call)}`,
    }));

  // Declared, not blanket: every entry must cover exactly the reads it says it covers.
  for (const entry of declared) {
    const covered = exempt.filter((call) => entryFor(call, declared) === entry);
    if (covered.length !== entry.exempts) {
      violations.push({
        file: `${entry.file} ${entry.fn || "(top level)"} ${entry.operation}`,
        line: 0,
        why: `entry declares ${entry.exempts} exempt read(s) and covers ${covered.length}${covered.length ? ` (line ${covered.map((call) => call.line).join(", ")})` : ""}: an exemption that grows or shrinks silently is the defect this guard exists to find. The entry keys ${entry.file} ${entry.fn || "(top level)"} ${entry.operation} ${entry.status}`,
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
      process.stdout.write(`  ${kind.padEnd(20)} ${call.file}:${call.line}  [${call.fn || "(top level)"} ${call.operation}]\n`);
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

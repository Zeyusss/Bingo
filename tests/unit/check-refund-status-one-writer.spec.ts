// The refund-status rule is proved by fixtures, and by one case that reads the tree itself.
//
// Each tree under fixtures/refund-status-one-writer is a shape the check has to get right:
// either it must report the write, or it must say why the write is out of scope. The
// fixtures carry a .txt suffix on top of their real extension so the real scan never reads
// them - every caught tree here is deliberately a write that must not exist, and a finding
// inside one is the rule working.
//
// The out-of-scope trees are the half that keeps the rule usable: a returned view of a row,
// a returned where clause and a write to order_cases are the shapes a name-based rule
// reports and a person then learns to ignore. They are asserted to produce no findings.
//
// The last cases are about the allow-list rather than about a write: an entry that matches
// nothing fails the run, one entry does not cover a second write in the same function, and
// the entries the real tree carries are held to the statements they name, so an edit to any
// of the twenty writes shows up as a dead entry instead of as silence.
import fs from "fs";
import { spawnSync } from "child_process";
import os from "os";
import path from "path";

const { scan, report, ALLOW, FIELD, MODEL, DEFAULT_ROOTS } = require("../../scripts/check-refund-status-one-writer");

const FIXTURES = path.join(__dirname, "fixtures/refund-status-one-writer");

// The tree the check actually reads. One case below scans it, so an entry that stops matching a
// statement in it reds here rather than in CI after a verdict is already signed.
const REPO_ROOT = path.resolve(__dirname, "../..");

function materialise(name: string): string {
  const from = path.join(FIXTURES, name);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `refund-status-${name}-`));
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    // Any ".txt" suffix is stripped, not only ".ts.txt": the fixtures carry their real extension
    // underneath, and one of them is a .js file.
    const target = path.join(to, entry.name.endsWith(".txt") ? entry.name.slice(0, -4) : entry.name);
    fs.copyFileSync(source, target);
  }
  return to;
}

function run(name: string, allow: any[] = []) {
  return scan({ rootDir: materialise(name), roots: ["."], allow });
}

const REASON =
  "A second writer would let two paths decide a refund's state, which is how the column and the event log drift apart.";

function entryFor(finding: any, extra: any = {}) {
  return { rule: finding.rule, file: finding.file, fn: finding.fn, stmt: finding.stmt, reason: REASON, ...extra };
}

describe("the refund-status check", () => {
  it("reads the column and the model it is named for, so a rename cannot leave it scanning nothing", () => {
    expect(FIELD).toBe("refundStatus");
    expect(MODEL).toBe("orders");
    expect(ALLOW.length).toBeGreaterThan(0);
    for (const entry of ALLOW) {
      expect(entry.file).toMatch(/^(apps|scripts)\//);
      expect(entry.reason.length).toBeGreaterThan(80);
    }
  });

  it("reports a status written in the data of an orders write", () => {
    const result = run("caught-orders-write");
    expect(result.problems).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("updateMany via data");
    expect(result.findings[0].fn).toBe("promote");
    expect(result.ignored).toEqual([]);
  });

  // The roots and the extensions are one scope. `scripts/` holds plain JavaScript that writes
  // the column, and the first version of the walk read only .ts/.tsx - so growing the roots on
  // its own would have found nothing and the census would have stayed at twenty while claiming a
  // directory it could not see. This fixture is a .js file for that reason.
  it("reports a write in a plain JavaScript script, not only in the TypeScript sources", () => {
    const result = run("caught-js-backfill");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].file).toBe("sample.js");
    expect(result.findings[0].how).toBe("updateMany via data");
  });

  it("reports a patch object built first and spread into an orders write", () => {
    const result = run("caught-object-bound");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("updateMany via data");
  });

  it("reports a returned write descriptor, because the caller performs that write", () => {
    const result = run("caught-write-descriptor");
    expect(result.findings).toHaveLength(2);
    for (const finding of result.findings) expect(finding.how).toBe("returned write descriptor");
    expect(result.findings[0].fn).toBe("providerRefundWrite");
  });

  // The two shapes this census could not see, and the count that says so.
  //
  // A callback handed to a call is neither a view nor a write this walk can follow: the callee
  // builds the write's `data` from the literal, so the column lands in a statement that names no
  // column. The run printed "0 unlisted" over both of these until they were counted.
  it("counts a literal returned to a call as its callback, rather than excusing it as a view", () => {
    const result = run("callback-inline");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
    expect(result.callbackWrites).toHaveLength(1);
    expect(result.callbackWrites[0].callee).toBe("recordRefundOnOrder");
  });

  it("counts a builder handed to a call by name, including a shorthand property inside it", () => {
    const result = run("callback-named-builder");
    expect(result.findings).toEqual([]);
    expect(result.callbackWrites).toHaveLength(2);
    for (const site of result.callbackWrites) expect(site.callee).toBe("recordRefundOnOrder");
    expect(result.callbackWrites.map((site: { line: number }) => site.line).sort()).toEqual([4, 6]);
  });

  it("fails a strict run when the callback count moves off the number recorded", () => {
    const result = scan({ rootDir: materialise("callback-inline"), roots: ["."], allow: [], realTree: true });
    expect(report(result, { strict: true })).toBe(1);
  });

  // The probe the money reviewer ran against the first head: a `map` that builds write descriptors,
  // consumed by `updateMany`. Excusing every collection callback would call this clean, which is the
  // same shape as a bulk rewrite of the allow-listed sites.
  it("counts a map callback that builds write descriptors rather than excusing it as a report", () => {
    const result = run("callback-map-descriptor");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
    expect(result.callbackWrites).toHaveLength(1);
    expect(result.callbackWrites[0].callee).toBe("map");
  });

  // The descriptor rule is a set, so each key in it needs a fixture that carries only that key.
  // With only the `{ where, data }` probe, `DESCRIPTOR_KEYS` could shrink to ["where"] and stay green.
  it("counts a map callback whose literal carries only the data key", () => {
    const result = run("callback-data-descriptor");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
    expect(result.callbackWrites).toHaveLength(1);
    expect(result.callbackWrites[0].callee).toBe("map");
  });

  it("counts a map callback whose literal carries only the where key", () => {
    const result = run("callback-where-descriptor");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
    expect(result.callbackWrites).toHaveLength(1);
    expect(result.callbackWrites[0].callee).toBe("map");
  });

  it("counts a map callback whose literal carries only the update key", () => {
    const result = run("callback-update-descriptor");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
    expect(result.callbackWrites).toHaveLength(1);
    expect(result.callbackWrites[0].callee).toBe("map");
  });

  it("counts a map callback whose literal carries only the create key", () => {
    const result = run("callback-create-descriptor");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
    expect(result.callbackWrites).toHaveLength(1);
    expect(result.callbackWrites[0].callee).toBe("map");
  });

  it("counts a map callback whose literal carries only the $set key", () => {
    const result = run("callback-set-descriptor");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
    expect(result.callbackWrites).toHaveLength(1);
    expect(result.callbackWrites[0].callee).toBe("map");
  });

  it("still excuses a map callback whose literal carries no descriptor key, which builds a query arm", () => {
    const result = run("out-of-scope-map-callback");
    expect(result.findings).toEqual([]);
    expect(result.callbackWrites).toEqual([]);
    expect(result.ignored).toHaveLength(1);
  });

  it("does not report a write to order_cases, which is a different column with the same name", () => {
    const result = run("out-of-scope-case-column");
    expect(result.findings).toEqual([]);
  });

  it("does not report a returned view of a row", () => {
    const result = run("out-of-scope-returned-view");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toHaveLength(1);
  });

  it("does not report a returned where clause", () => {
    const result = run("out-of-scope-where");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toHaveLength(1);
  });

  it("does not report a select", () => {
    const result = run("out-of-scope-select");
    expect(result.findings).toEqual([]);
    expect(result.ignored).toEqual([]);
  });

  it("allows the caught write once an entry names it", () => {
    const scanned = run("caught-orders-write");
    const result = run("caught-orders-write", [entryFor(scanned.findings[0])]);
    expect(result.problems).toEqual([]);
    expect(result.findings[0].allow).toBeTruthy();
    expect(report(result, { strict: true })).toBe(0);
  });

  it("fails on an entry that names a statement no write matches", () => {
    const result = run("caught-orders-write", [
      { rule: "RS1", file: "sample.ts", fn: "promote", stmt: "nothing like this", reason: REASON },
    ]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("matches no write");
    expect(report(result, { strict: true })).toBe(1);
  });

  it("fails when one entry covers a second write in the same function", () => {
    const scanned = run("caught-two-identical-writes");
    expect(scanned.findings).toHaveLength(2);
    // Two writes, one entry: the second must not be absorbed by the first's argument.
    const result = run("caught-two-identical-writes", [entryFor(scanned.findings[0])]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("declares 1");
  });

  it("lets one entry declare the two occurrences of a statement it covers", () => {
    const scanned = run("caught-two-identical-writes");
    const result = run("caught-two-identical-writes", [entryFor(scanned.findings[0], { count: 2 })]);
    expect(result.problems).toEqual([]);
    expect(result.findings.filter((finding: any) => finding.allow)).toHaveLength(2);
  });

  it("holds the real tree's entries to the statements they name, one per occurrence", () => {
    const declared = ALLOW.reduce((sum: number, entry: any) => sum + (entry.count ?? 1), 0);
    // The tree's twenty-four writes, each with an argument. A change to any of them makes its
    // entry dead and the strict run red, which is the point of keying on the statement.
    // Twenty-two before the undo's parking write: the descriptor the shared promotion returns is
    // a write here, and both of its callers name their own status field rather than spreading it,
    // because a spread status is a non-write to this census and an unreadable pair to the count
    // guard. Spelling it costs one entry per caller and keeps both guards reading. The
    // twenty-third is the undo's reverted arm, which writes the status on the row it has just
    // restored so a debt the cancellation could not settle keeps an owner.
    // The twenty-fourth is the sweep's immediate hand-off for an unpriced refund. The
    // twenty-fifth is the case door's hand refund on a rail with no provider that can send: the
    // order-side record of the same refund the cancel door queues, written with that door's own
    // where and priced by that door's own function.
    // The twenty-sixth and twenty-seventh arrived with the cancel door's two arms: the
    // `unattributable` write that was already here and the `provider-unreadable-permanent` arm beside it, which
    // now writes the same record in the same vocabulary (rule 3060). They are two entries because
    // this census keys on the statement and the two arms are two statements - one writer in a
    // second arm of the same door, not a new writer.
    // The twenty-eighth is the sweep's attempt claim, and it is a new writer rather than a re-key:
    // it used to write no status at all, so it was not in this census, and it now names `pending`
    // in its data when it takes an owed-and-unread row into the machine. The number moves because
    // the write genuinely writes one, not because the rule was widened.
    // The twenty-ninth is the case settle's close onto the order: a provider refund that reached
    // the order's total while a person was working the case leaves the row `manual_pending` - the
    // webhook refuses it by design - so the settle is the write that says the money is back, and it
    // has to write inside its own transaction beside the case row and its settle event. It is a
    // declared second writer rather than a re-key, and the entry in the script carries why the
    // existing writer cannot be called there. The number moves because the tree genuinely writes
    // one more `refundStatus`, not because the rule was widened.
    // The thirtieth is the sweep's refusal arm: a row the provider refused is written `manual` with
    // the stamp and a note naming the refusal, in the same compare-and-set shape the cancel door uses
    // for the same answer. It is a declared writer rather than a re-key, because the arm used to
    // leave the row at `pending` with the generic hand-over words - a refusal the queue could not
    // tell from a row nobody had managed to ask about. The day-long hand-over beside it was re-keyed,
    // not counted twice: its statement changed and its entry was rewritten to match, which is why the
    // number moves by one.
    // The thirty-first is the refund obligation: its record became two arms, and the status-only arm
    // is a literal the census can walk where the single spread it replaces was one of the unresolved
    // patch-builders. So the tree writes one more `refundStatus` statement, and the entry beside it
    // says why the figure is not written on a row that already carries one.
    // The thirty-second is the status-only descriptor for an unread provider answer.
    // Its entry records the shared sweep transition and paid-order close without adding
    // an unresolved spread or treating the absence of an answer as a settlement.
    // The thirty-third is the sweep's catch, when the throw it caught was a provider refusal: the
    // row becomes `manual` with the refusal stamp and the refusal note, pinned to `pending` so a row
    // another writer moved keeps its state. It is a declared writer rather than a re-key, because
    // the catch used to write a note and leave the row `pending` - a refusal the queue could not
    // tell from a row nobody had managed to ask about.
    // The thirty-ninth is row 4,439's closes: four of the statements above now write the column on
    // two arms - refunded when the row's own figure records a refund that really went back, null
    // when it does not - so each declares the two writes its one statement makes, and the disputed
    // stamp's clear in closeLostChargeback is a second statement in that function with its own
    // entry. Six more declarations, one more entry: four counts widened, one added, one stale entry
    // removed because the statement it named no longer exists.
    expect(declared).toBe(39);
    // The entries whose one statement writes the column more than once, and how many times. The
    // count is how the census says "one statement, two arms", and it is what lets a two-arm write be
    // a single entry - the alternative, two entries over one statement, is the shape this check
    // reads as a second writer.
    const doubled = ALLOW.filter((entry: any) => entry.count);
    expect(doubled.map((entry: any) => [entry.fn, entry.count]).sort()).toEqual([
      ["closeLostChargeback", 2],
      ["closeLostChargeback", 4],
      ["decideCase", 2],
      ["reopenCase", 2],
      ["settleManualRefund", 2],
    ]);
  });

  it("finds nothing to object to in the real tree, which is the half the fixtures cannot see", () => {
    // The fixtures prove the rule on shapes; this proves the entries against the statements that
    // are actually in the tree. It is the case that was missing on 2026-12-24: a cut changed a
    // pinned statement in case-decision.ts and refreshed the sibling script's entry while the
    // count guard's entry for the same write went dead - jest stayed green and the red arrived in
    // CI with the verdict already signed. Any unrelated statement change reds this too, and that
    // is the point rather than a cost: a guard whose objection arrives after the signature is a
    // guard whose objection gets waived.
    const result = scan({ rootDir: REPO_ROOT, roots: DEFAULT_ROOTS, allow: ALLOW, realTree: true });
    // The flag is what makes the spread arm run, and until this line existed nothing could tell
    // whether it had: dropping `realTree: true` here, or from the CLI's own scan call, left every
    // case green and the command line at exit 0 under --strict. So the assertion is on the flag
    // itself - a scan of the repository that says it is a scan of the repository - and the two
    // results below are only worth reading when it is true.
    expect(result.realTree).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.findings.filter((finding: any) => finding.fn === "refundUnverifiedTransition")).toEqual([
      expect.objectContaining({
        rule: "RS1",
        how: "returned write descriptor",
        words: ["unverified"],
        allow: expect.objectContaining({ fn: "refundUnverifiedTransition" }),
      }),
    ]);
    expect(report(result, { strict: true })).toBe(0);
  });

  it("reports a write that decides the stamp and leaves the kind standing (RS5)", () => {
    // The shape that made the kind column inert at the surfaces: `providerRefusalOf` asks the kind
    // BEFORE it looks at the stamp, so a row whose stamp a write erased still answered "the provider
    // refused this" - and a refused check kept the check's sentence on a row the write had just
    // decided nobody refused. RS3 asks only `manual` writes about the stamp and RS4 only the cancel
    // door, so neither could see a clearing write in a case decision or a dispute route.
    //
    // The fixture is written here rather than added to fixtures/: it is one statement, and the two
    // arms of the rule are the difference between two versions of it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refund-status-unpaired-"));
    const write = (data: string) =>
      fs.writeFileSync(
        path.join(dir, "undo.ts"),
        [
          "const cleared = await prisma.orders.updateMany({",
          "  where: { id: order.id },",
          `  data: { ${data} },`,
          "});",
          "",
        ].join("\n"),
      );

    write('refundStatus: "manual", refundProviderRefusedAt: null');
    const unpaired = scan({ rootDir: dir, roots: ["."], allow: [] });
    expect(unpaired.pairFindings.map((finding: any) => finding.rule)).toEqual(["RS5"]);
    expect(unpaired.pairFindings[0].stmt).toContain("refundProviderRefusedAt: null");
    // And the run fails on it, at any run rather than only under --strict: a stale kind prints a
    // refusal nobody made, which is the defect rather than a house style.
    expect(report(unpaired, {})).toBe(1);

    // The paired write is the rule satisfied, not a second finding: the same statement naming the
    // kind is what every writer does now, and a rule that flagged it would flag the whole tree.
    write('refundStatus: "manual", refundProviderRefusedAt: null, refundRefusalKind: null');
    expect(scan({ rootDir: dir, roots: ["."], allow: [] }).pairFindings).toEqual([]);

    // And the real tree has none, which is the half the fixture cannot see.
    const real = scan({ rootDir: REPO_ROOT, roots: DEFAULT_ROOTS, allow: ALLOW, realTree: true });
    expect(real.pairFindings).toEqual([]);
  });

  it("runs the way the command line does: it says which tree it scanned, and --strict passes on this one", () => {
    // Nothing in this file drove the CLI, so the flag, the --strict exit code and the scope line were
    // all unobserved: a rootDir that was not "." would have made realTree false, kept the strict
    // spread gate at :1142 silent, and left every case green. The scope now says which tree it
    // walked, and this asserts the printed scope rather than the inferred flag, because the
    // inference is the part a reader cannot see.
    const run = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/check-refund-status-one-writer.js"), "--strict"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("scope: real tree,");
  });
});

// The refunded-minor rule is proved by fixtures, and by cases that read the tree itself.
//
// Each tree under fixtures/refunded-minor-writes is a shape the check has to get right: either it
// must report the write (or the unstated claim), or it must say why the shape is out of scope. The
// fixtures carry a .txt suffix on top of their real extension so the real scan never reads them -
// every caught tree here is deliberately a write that must not exist, and a finding inside one is
// the rule working.
//
// The two doors are asserted separately, because they fail separately: a raw write of the column
// outside the writer is RM1, and a routed site that states no claim is RM2. A census that only held
// the first would leave a site writing the column without saying what it priced from, which is the
// row this cut is for.
//
// The last cases are about the run rather than about a write: a walk that finds nothing exits 1
// instead of passing on an empty set, an entry that matches no write fails, and the entries the real
// tree carries are held to the statements they name, so an edit to any of them shows up as a dead
// entry instead of as silence.
import fs from "fs";
import { spawnSync } from "child_process";
import os from "os";
import path from "path";

const {
  scan,
  report,
  ALLOW,
  CLAIM_KEYS,
  FIELD,
  WRITER,
  MODEL,
  DEFAULT_ROOTS,
  PATCH_HELPERS,
  MONEY_PRIMITIVES,
} = require("../../scripts/check-refunded-minor-writes");

const FIXTURES = path.join(__dirname, "fixtures/refunded-minor-writes");

// The tree the check actually reads. The cases below scan it, so an entry that stops matching a
// statement in it reds here rather than in CI after a verdict is already signed.
const REPO_ROOT = path.resolve(__dirname, "../..");

function materialise(name: string): string {
  const from = path.join(FIXTURES, name);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `refunded-minor-${name}-`));
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name.endsWith(".txt") ? entry.name.slice(0, -4) : entry.name);
    fs.copyFileSync(source, target);
  }
  return to;
}

function run(
  name: string,
  options: { allow?: Record<string, unknown>[]; realTree?: boolean } = {}
) {
  return scan({
    rootDir: materialise(name),
    roots: ["."],
    allow: options.allow ?? [],
    realTree: options.realTree ?? false,
  });
}

type Finding = { file: string; fn: string; stmt: string };

const REASON =
  "A second writer of the committed figure would let two paths price the same money, which is how the column and the ledger drift apart.";

function entryFor(finding: Finding, extra: Record<string, unknown> = {}) {
  // A correction by default, because it is the state a site with nothing to append should reach for
  // and the cheapest one to write down: a reason and nothing else. The fixtures' functions append
  // nothing, so this is also the state they are.
  return {
    file: finding.file,
    fn: finding.fn,
    stmt: finding.stmt,
    reason: REASON,
    correction: CORRECTION,
    ...extra,
  };
}

const CORRECTION =
  "A fixture write, not a movement: it stands in for a statement that puts a figure back rather than moving money, so there is nothing for the log to hear.";

const entryForFile = (file: string, fn: string) => {
  const entry = ALLOW.find((candidate: any) => candidate.file === file && candidate.fn === fn);
  if (!entry) throw new Error(`no entry for ${file} in ${fn}`);
  return entry;
};

describe("the refunded-minor census", () => {
  it("reads the column, the writer and the model it is named for, so a rename cannot leave it scanning nothing", () => {
    expect(FIELD).toBe("refundedMinor");
    expect(WRITER).toBe("writeRefundedMinor");
    expect(MODEL).toBe("orders");
    expect(DEFAULT_ROOTS).toContain("scripts");
    expect(PATCH_HELPERS.has("recordRefundOnOrder")).toBe(true);
    expect(ALLOW.length).toBeGreaterThan(0);
    for (const entry of ALLOW) {
      expect(entry.file).toMatch(/^(apps|scripts)\//);
      expect(entry.reason.length).toBeGreaterThan(80);
    }
    // There is one claim form, and the opt-out that used to sit beside it is gone from the writer's
    // type rather than allow-listed here: a list of sites that may claim nothing is a list of the
    // defect the writer exists to stop.
    expect(CLAIM_KEYS).toEqual(["expectMinor"]);
  });

  it("reports a figure written in the data of an orders write", () => {
    const result = run("caught-orders-write");
    expect(result.problems).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("updateMany via data");
    expect(result.findings[0].fn).toBe("promote");
    expect(result.findings[0].allow).toBeUndefined();
  });

  it("reports a returned write descriptor, because the caller performs that write", () => {
    const result = run("caught-returned-descriptor");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("returned write descriptor");
  });

  it("reports a builder handed to the patch helper by name, because the write is the helper's and the decision is the builder's", () => {
    const result = run("caught-patch-builder");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("returned write descriptor");
    expect(result.findings[0].fn).toBe("patch");
  });

  it("does not report a select, a returned view of a row, or a returned where clause", () => {
    // A select is not a write and is skipped where it stands; a returned view and a returned where
    // clause are counted as shapes the rule looked at and refused, so the run shows it read them.
    const select = run("out-of-scope-select");
    expect(select.findings).toEqual([]);
    for (const name of ["out-of-scope-view", "out-of-scope-where"]) {
      const result = run(name);
      expect(result.findings).toEqual([]);
      expect(result.ignored).toHaveLength(1);
    }
  });

  it("allows the caught write once an entry names it, and refuses it when the entry names another statement", () => {
    const caught = run("caught-orders-write");
    const finding = caught.findings[0];
    const allowed = run("caught-orders-write", { allow: [entryFor(finding)] });
    expect(allowed.findings[0].allow).toBeDefined();
    expect(allowed.problems).toEqual([]);

    const wrong = run("caught-orders-write", { allow: [entryFor(finding, { stmt: "a statement that is not there" })] });
    expect(wrong.problems).toHaveLength(1);
    expect(wrong.problems[0]).toContain("matches no write");
  });

  it("reports a routed site that states no claim, because that is the weaker of the two behaviours", () => {
    const result = run("claim-missing");
    expect(result.claims).toHaveLength(1);
    expect(result.unstatedClaims).toHaveLength(1);
    expect(report(result, { strict: true })).toBe(1);
  });

  it("fails a walk that found nothing rather than passing on an empty set", () => {
    // The tree a broken root or a rename leaves behind: one file, no write of the column. A rule
    // that reported only problems would call this clean, which is the defect this case exists for.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "refunded-minor-empty-"));
    fs.writeFileSync(path.join(empty, "nothing.ts"), "export const nothing = 1;\n");
    const result = scan({ rootDir: empty, roots: ["."], allow: [], realTree: true });
    expect(result.findings).toEqual([]);
    expect(result.emptyWalk).toBe(true);
    expect(report(result, { strict: true })).toBe(1);
  });

  it("holds the real tree's entries to the statements they name, one per occurrence", () => {
    const result = scan({ rootDir: REPO_ROOT, realTree: true });
    expect(result.problems).toEqual([]);
    expect(result.findings).toHaveLength(ALLOW.length);
    expect(result.findings.filter((finding: Finding & { allow?: unknown }) => !finding.allow)).toEqual([]);
    // Two routed sites, both claiming: the census reads the call sites as well as the writes, and a
    // routed site that stopped stating its claim would move this number.
    expect(result.claims).toHaveLength(2);
    expect(result.unstatedClaims).toEqual([]);
    for (const claim of result.claims) {
      expect(claim.mode.stated).toEqual(["expectMinor"]);
    }
  });

  // RM3. Every allow-listed write says what it does with the movement, and the three states are the
  // whole rule: it appends, it is a primitive whose callers do, or it is a correction that must not.
  // The cases below are about the rule refusing, because a rule that only ever passes is the shape
  // this file has been bitten by before.
  it("reports an entry that says nothing about the movement", () => {
    const caught = run("caught-orders-write");
    const finding = caught.findings[0];
    const { correction, ...undeclared } = entryFor(finding);
    const result = run("caught-orders-write", { allow: [undeclared] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("declares none of appends, callers or correction");
    expect(report(result, { strict: false })).toBe(1);
  });

  it("reports an entry that says it appends when the function appends nothing", () => {
    const entry = entryForFile("scripts/repair-refunded-minor.js", "main");
    const result = scan({
      rootDir: REPO_ROOT,
      realTree: false,
      allow: [{ ...entry, correction: undefined, appends: true }],
    });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("no append of a movement kind");
  });

  it("reports a correction whose function appends, because a correction moves no money", () => {
    const entry = entryForFile("apps/order-service/src/controllers/order/orders.ts", "createOrder");
    const result = scan({
      rootDir: REPO_ROOT,
      realTree: false,
      allow: [{ ...entry, appends: undefined, correction: CORRECTION }],
    });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("declares a correction and appends");
  });

  it("reports an appendsAt site that appends nothing, because the claim is where the movement is logged", () => {
    const entry = entryForFile("apps/order-service/src/utils/order-refund-record.ts", "recordRefundedMinor");
    const result = scan({
      rootDir: REPO_ROOT,
      realTree: false,
      allow: [
        {
          ...entry,
          appendsAt: ["apps/order-service/src/utils/order-refund-record.ts:withRefundedMinor"],
        },
      ],
    });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("no append of a refund kind");
  });

  // RM4: the pairing. An append proves the log heard the write; the pairing proves it heard the
  // right thing - the kind against whether money moved.
  it("reports a pair whose declaration disagrees with the call it names, because the key is the call site", () => {
    const entry = entryForFile("apps/order-service/src/utils/order-refund-record.ts", "recordRefundedMinor");
    const money = entry.money.map((pair: any) =>
      pair.at.endsWith("withRefundedMinor:2058") ? { ...pair, moves: true } : pair,
    );
    const result = scan({ rootDir: REPO_ROOT, realTree: false, allow: [{ ...entry, money }] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("withRefundedMinor:2058");
    expect(result.unstatedAppends[0]).toContain("that call passes");
    expect(result.unstatedAppends[0]).toContain("The key is the call site");
  });

  it("keys each call site, so two calls to one function cannot share one movement", () => {
    // `decideCase` calls the primitive twice and passes a different `moneyMoved` each time. The
    // declaration keys on the call site, and the check reads what the call itself passes - so
    // swapping the two calls' declared movement is a finding that names the call, not the function.
    const entry = entryForFile("apps/order-service/src/utils/order-refund-record.ts", "recordRefundedMinor");
    const swapped = entry.money.map((pair: any) => {
      if (pair.at.endsWith("decideCase:3003")) return { ...pair, moves: true };
      if (pair.at.endsWith("decideCase:3564")) return { ...pair, moves: "status" };
      return pair;
    });
    const result = scan({ rootDir: REPO_ROOT, realTree: false, allow: [{ ...entry, money: swapped }] });
    expect(result.unstatedAppends).toHaveLength(2);
    expect(result.unstatedAppends[0]).toContain("decideCase:3003");
    expect(result.unstatedAppends[0]).toContain("that call passes");
    expect(result.unstatedAppends[1]).toContain("decideCase:3564");
    // And a pair naming a line no call sits on is a dead entry rather than a claim.
    const moved = entry.money.map((pair: any) =>
      pair.at.endsWith("decideCase:3564") ? { ...pair, at: pair.at.replace(":3564", ":3599") } : pair,
    );
    const gone = scan({ rootDir: REPO_ROOT, realTree: false, allow: [{ ...entry, money: moved }] });
    expect(gone.unstatedAppends.some((message: string) => message.includes(":3564"))).toBe(true);
    // Moving one pair leaves its own call unnamed, so that red is the missing-site sentence and it
    // says nothing about the dead line. The dead-entry sentence needs the state where every real call
    // is named and one pair sits on a line no call occupies - a fourth pair, not a moved one.
    const extra = [
      ...entry.money,
      {
        at: "apps/order-service/src/utils/case-decision.ts:decideCase:3599",
        moves: true,
        kinds: ["refund_settled"],
      },
    ];
    const dead = scan({ rootDir: REPO_ROOT, realTree: false, allow: [{ ...entry, money: extra }] });
    expect(dead.unstatedAppends.some((message: string) => message.includes(":3599") && message.includes("no call to"))).toBe(true);
  });

  it("runs the pairing only for the primitives the set names, not for every entry that declares a caller", () => {
    // The gate is `MONEY_PRIMITIVES.has(entry.fn)`, and this header has been wrong twice about which
    // gate it reads, so the sentence that names it needs a case that moves the set alone.
    // `refundRecord` is outside the set: it declares `callers`, its append is `cancelOrder`'s, and a
    // `money` array on it is read by nothing. The same entry with the same pair is silent while the
    // function is out of the set and reds the moment the set names it - and the two halves are
    // separable, because a case that moved the declaration and the set together would pass with
    // either half missing.
    const entry = entryForFile("apps/order-service/src/controllers/order/orders.ts", "refundRecord");
    const declared = {
      ...entry,
      money: [
        {
          at: "apps/order-service/src/controllers/order/orders.ts:refundRecord:1",
          moves: true,
          kinds: ["refund_settled"],
        },
      ],
    };
    // (a) the declaration alone: the pairing does not run for this function, so a pair that would red
    // inside the gate is not read at all.
    const outside = scan({ rootDir: REPO_ROOT, realTree: false, allow: [declared] });
    expect(outside.unstatedAppends).toEqual([]);
    // The set as this case found it. The delete below is what restores the one name this case adds,
    // and a re-scan proves the gate reads the restored set - but a re-scan cannot see a second name
    // some later edit adds and forgets, so the set is compared whole after the `finally` as well.
    // Snapshot rather than a literal list: a legitimate second primitive keeps this green, a residue
    // does not.
    const before = [...MONEY_PRIMITIVES];
    // (b) the set alone: the same entry, unchanged, is now paired - and its pair names a line no call
    // to the primitive occupies, which is a finding inside the gate.
    MONEY_PRIMITIVES.add("refundRecord");
    try {
      const inside = scan({ rootDir: REPO_ROOT, realTree: false, allow: [declared] });
      expect(inside.unstatedAppends).toHaveLength(1);
      expect(inside.unstatedAppends[0]).toContain("refundRecord");
      expect(inside.unstatedAppends[0]).toContain("no call to refundRecord is there");
    } finally {
      MONEY_PRIMITIVES.delete("refundRecord");
    }
    // Two different halves: the re-scan proves the gate reads the restored set, and the snapshot
    // proves the set is whole - a name this case never added would leave the re-scan green.
    expect([...MONEY_PRIMITIVES]).toEqual(before);
    expect(scan({ rootDir: REPO_ROOT, realTree: false, allow: [declared] }).unstatedAppends).toEqual([]);
  });

  it("holds a passthrough's kinds to the append sites, not to the function it sits in", () => {
    // The other half of the `caller` word. `withRefundedMinor` appends nothing itself: its movement is
    // the callers', so the kinds are checked against every append site - and `repriceForClearedLoss`
    // writes only `refund_committed`, so declaring `refund_settled` here has to red naming that site.
    // Deleting the branch that does this comparison leaves the suite green without this case.
    const entry = entryForFile("apps/order-service/src/utils/order-refund-record.ts", "recordRefundedMinor");
    const money = entry.money.map((pair: any) =>
      pair.at.endsWith("withRefundedMinor:2058") ? { ...pair, kinds: [...pair.kinds, "refund_settled"] } : pair,
    );
    const result = scan({ rootDir: REPO_ROOT, realTree: false, allow: [{ ...entry, money }] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("withRefundedMinor:2058");
    expect(result.unstatedAppends[0]).toContain("refund_settled");
  });

  it("reports a passthrough pair whose call has already answered the movement, because a passthrough passes its parameter", () => {
    // The passthrough arm's own check. The fixture tree has a real call to the primitive that passes a
    // literal `moneyMoved: true` while the pair declares `"caller"`: the decision is at this function's
    // callers, or it is here, and a literal says it is here. Disabling that branch - `if (false && call
    // && call.movesArg !== "status")` - leaves every other case green, which is what this one holds.
    const first = run("caller-literal");
    const write = first.findings[0];
    const base = {
      file: write.file,
      fn: write.fn,
      stmt: write.stmt,
      reason: REASON,
      callers: [`${write.file}:withRefundedMinorLike`],
      appendsAt: [`${write.file}:logTheMovement`],
    };
    // The call site's key is read from the walk's own record of the call rather than counted by hand,
    // so a fixture edit cannot leave this case pointing at a line nothing sits on.
    const call = first.descriptorCalls.find((candidate: any) => candidate.callee === write.fn);
    expect(call).toBeTruthy();
    expect(call.movesArg).toBe(true);
    const site = `${call.file}:${call.fn}:${call.line}`;
    const result = run("caller-literal", {
      allow: [{ ...base, money: [{ at: site, moves: "caller", kinds: ["refund_committed"] }] }],
    });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("decides its movement at its callers");
    expect(result.unstatedAppends[0]).toContain("passes true");
  });

  // The `other` escape: a pair may name a second append the function logs under a reason of its own.
  // No entry in the real tree has ever carried one, so neither its acceptance nor its refusal has run
  // until these two cases. They share the `other-reason` fixture, whose call to the primitive passes
  // no `moneyMoved` - the one shape where a reservation pair can sit on a function that also appends
  // a settlement.
  function otherPair(extra: Record<string, unknown>) {
    const first = run("other-reason");
    const write = first.findings[0];
    const call = first.descriptorCalls.find((candidate: any) => candidate.callee === write.fn);
    expect(call).toBeTruthy();
    expect(call.movesArg).toBe(false);
    const site = `${call.file}:${call.fn}:${call.line}`;
    const entry = {
      file: write.file,
      fn: write.fn,
      stmt: write.stmt,
      reason: REASON,
      callers: [`${write.file}:withReservation`],
      appendsAt: [`${write.file}:withReservation`],
      money: [{ at: site, moves: false, kinds: ["refund_settled"], ...extra }],
    };
    return { site, entry };
  }

  it("excuses a settlement a pair names under `other`, when the reason says which append is which", () => {
    const { site, entry } = otherPair({
      other:
        "The settlement this pair excuses is the refund_settled entry withReservation writes for the buyer's notice, not a movement of this write.",
    });
    const result = run("other-reason", { allow: [entry] });
    expect(result.unstatedAppends).toEqual([]);
    // And the same pair without the reason is the red the escape exists to answer, so this green is
    // the escape working rather than the reservation arm having stopped reporting.
    const { entry: withoutReason } = otherPair({});
    const refused = run("other-reason", { allow: [withoutReason] });
    expect(refused.unstatedAppends).toHaveLength(1);
    expect(refused.unstatedAppends[0]).toContain(site);
    expect(refused.unstatedAppends[0]).toContain("A settlement for a write that moved nothing");
  });

  it("reports an `other` too short to say which append is which, because the sentence is the whole escape", () => {
    // The refusal is the half that rots: an acceptance case alone leaves it on faith. A reason under
    // forty characters is a bare flag with words around it, and this branch is what stops a
    // settlement hiding behind one.
    const { site, entry } = otherPair({ other: "the buyer's notice" });
    const result = run("other-reason", { allow: [entry] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain(site);
    expect(result.unstatedAppends[0]).toContain("gives no reason of its own");
  });

  // The escape's blast radius. `other` excuses one thing - a reservation at a function that also
  // appends a settlement - and nothing else: a kind the function does not write still reds, and a
  // declaration that disagrees with its own call still reds, whatever the reason says. Both guards
  // read as incidental conditions beside a reason field, so a later cut that adds `&& !pair.other`
  // to either of them would make the escape do what its name suggests and nothing would notice.
  it("refuses a kind the function does not write, whatever the `other` reason says", () => {
    const { site, entry } = otherPair({
      kinds: ["refund_settled", "refund_committed"],
      other:
        "The settlement this pair excuses is the refund_settled entry withReservation writes for the buyer's notice, not a movement of this write.",
    });
    const result = run("other-reason", { allow: [entry] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain(site);
    expect(result.unstatedAppends[0]).toContain("refund_committed");
    expect(result.unstatedAppends[0]).toContain("A kind the entry names that the site does not write");
  });

  it("refuses a declaration that disagrees with its own call, whatever the `other` reason says", () => {
    const { site, entry } = otherPair({
      moves: true,
      other:
        "The settlement this pair excuses is the refund_settled entry withReservation writes for the buyer's notice, not a movement of this write.",
    });
    const result = run("other-reason", { allow: [entry] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain(site);
    expect(result.unstatedAppends[0]).toContain("that call passes");
    expect(result.unstatedAppends[0]).toContain("The key is the call site");
  });

  it("refuses a pair that says money moved at a site that appends no settlement, whatever the reason says", () => {
    // The settled guard: `moves: true` claims money moved, and the one kind that says so is
    // `refund_settled`. A valid `other` must not excuse it - prose cannot put a kind in a log.
    const first = run("other-moved-no-settlement");
    const write = first.findings[0];
    const call = first.descriptorCalls.find((candidate: any) => candidate.callee === write.fn);
    expect(call).toBeTruthy();
    expect(call.movesArg).toBe(true);
    const site = `${call.file}:${call.fn}:${call.line}`;
    const entry = {
      file: write.file,
      fn: write.fn,
      stmt: write.stmt,
      reason: REASON,
      callers: [`${write.file}:movedWithNoSettlement`],
      appendsAt: [`${write.file}:movedWithNoSettlement`],
      money: [
        {
          at: site,
          moves: true,
          kinds: ["refund_committed"],
          other:
            "The refund_committed entry this pair excuses is the movement the same function logs for the buyer's notice, not the settlement this pair claims.",
        },
      ],
    };
    const result = run("other-moved-no-settlement", { allow: [entry] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain(site);
    expect(result.unstatedAppends[0]).toContain("moves money and that function appends no refund_settled");
  });

  it("refuses a status-driven pair at a function with one arm, whatever the reason says", () => {
    // The status guard: a pair whose kind follows `moneyMoved` has two arms, so a function that
    // appends one of them has lost the other. A valid `other` must not excuse that either.
    const first = run("other-status-one-arm");
    const write = first.findings[0];
    const call = first.descriptorCalls.find((candidate: any) => candidate.callee === write.fn);
    expect(call).toBeTruthy();
    expect(call.movesArg).toBe("status");
    const site = `${call.file}:${call.fn}:${call.line}`;
    const entry = {
      file: write.file,
      fn: write.fn,
      stmt: write.stmt,
      reason: REASON,
      callers: [`${write.file}:statusWithoutBothArms`],
      appendsAt: [`${write.file}:statusWithoutBothArms`],
      money: [
        {
          at: site,
          moves: "status",
          kinds: ["refund_settled"],
          other:
            "The settlement this pair excuses is the refund_settled entry the same function writes for the buyer's notice, not the second arm of the decision this pair claims.",
        },
      ],
    };
    const result = run("other-status-one-arm", { allow: [entry] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain(site);
    expect(result.unstatedAppends[0]).toContain("One arm of the decision has lost its append");
  });

  it("refuses a passthrough whose call has answered the movement, whatever the reason says", () => {
    // The passthrough arm's first guard, with a valid `other` on the pair: the call passes a literal
    // `moneyMoved: true`, so the decision is at this site and not at the function's callers, and the
    // reason cannot move it below.
    const first = run("caller-literal");
    const write = first.findings[0];
    const call = first.descriptorCalls.find((candidate: any) => candidate.callee === write.fn);
    expect(call).toBeTruthy();
    expect(call.movesArg).toBe(true);
    const site = `${call.file}:${call.fn}:${call.line}`;
    const entry = {
      file: write.file,
      fn: write.fn,
      stmt: write.stmt,
      reason: REASON,
      callers: [`${write.file}:withRefundedMinorLike`],
      appendsAt: [`${write.file}:logTheMovement`],
      money: [
        {
          at: site,
          moves: "caller",
          kinds: ["refund_committed"],
          other:
            "The settlement this pair excuses is the refund_settled entry the callers log for the buyer's notice, not the decision this pair places below.",
        },
      ],
    };
    const result = run("caller-literal", { allow: [entry] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain(site);
    expect(result.unstatedAppends[0]).toContain("decides its movement at its callers");
  });

  it("refuses a passthrough kind its callers do not all write, whatever the reason says", () => {
    // The passthrough arm's second guard: the kinds are the append sites', so a declared kind no
    // append site writes has to red - with a valid `other` on the pair, so the reason is not the arm
    // doing the refusing. The call passes its own parameter, so the first caller guard does not fire
    // and this one is the one being read.
    const first = run("other-caller-one-arm");
    const write = first.findings[0];
    const call = first.descriptorCalls.find((candidate: any) => candidate.callee === write.fn);
    expect(call).toBeTruthy();
    expect(call.movesArg).toBe("status");
    const site = `${call.file}:${call.fn}:${call.line}`;
    const entry = {
      file: write.file,
      fn: write.fn,
      stmt: write.stmt,
      reason: REASON,
      callers: [`${write.file}:passthroughOneArm`],
      appendsAt: [`${write.file}:passthroughOneArm`],
      money: [
        {
          at: site,
          moves: "caller",
          kinds: ["refund_settled", "refund_committed"],
          other:
            "The settlement this pair excuses is the refund_settled entry the callers log for the buyer's notice, not the kind this pair claims they write.",
        },
      ],
    };
    const result = run("other-caller-one-arm", { allow: [entry] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain(site);
    expect(result.unstatedAppends[0]).toContain("not every append site writes");
  });

  it("reports a primitive that decides whether money moved and declares no movement for a site", () => {
    const entry = entryForFile("apps/order-service/src/utils/order-refund-record.ts", "recordRefundedMinor");
    const money = entry.money.filter((pair: any) => !pair.at.endsWith("withRefundedMinor:2058"));
    const result = scan({ rootDir: REPO_ROOT, realTree: false, allow: [{ ...entry, money }] });
    expect(result.unstatedAppends).toHaveLength(1);
    expect(result.unstatedAppends[0]).toContain("withRefundedMinor:2058");
    expect(result.unstatedAppends[0]).toContain("declares no movement");
  });

  it("holds every entry in the real tree to a declaration, and keeps the repair script a correction", () => {
    const result = scan({ rootDir: REPO_ROOT, realTree: true });
    expect(result.unstatedAppends).toEqual([]);
    // The pairing is declared for every append site of the primitive that decides whether money
    // moved: one status-driven site and two reservations.
    expect(result.declared.money).toBe(3);
    // The one site that must not append is declared as the one site that must not append: an entry
    // for it that said `appends` would be the finding, and this is the case that pins the state
    // rather than the count.
    expect(entryForFile("scripts/repair-refunded-minor.js", "main").correction).toBeTruthy();
    const states = ALLOW.map((entry: any) =>
      entry.appends !== undefined ? "appends" : entry.callers !== undefined ? "callers" : entry.correction !== undefined ? "correction" : "none",
    );
    expect(states.filter((state: string) => state === "none")).toEqual([]);
    expect(states.filter((state: string) => state === "correction")).toHaveLength(1);
  });

  it("runs the way the command line does: it says which tree it scanned, and --strict passes on this one", () => {
    const out = spawnSync("node", ["scripts/check-refunded-minor-writes.js", "--strict"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("scope: real tree");
    expect(out.stdout).toContain(`${ALLOW.length} allow-listed, 0 unlisted`);
  });
});

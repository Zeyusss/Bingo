// The rule reader is proved by fixtures, not by the repo it reads.
//
// Each tree under fixtures/count-guard is a shape the checker has to get right:
// either it must report the write, or it must say why the write is out of scope.
// The fixtures carry a .txt suffix on top of their real extension so the real
// scan never reads them - every tree here is deliberately wrong, and a finding
// inside one is the rule working, not a defect in this repo. The helper below
// copies a tree into a temporary directory and renames the files back, which is
// the only thing it does.
//
// The last two cases are about the allow-list rather than about a write: an
// entry that matches nothing fails the run, and an entry keyed on one call does
// not cover an identical call at another site.
import fs from "fs";
import os from "os";
import path from "path";

const { scan } = require("../../scripts/count-guard-check");

const FIXTURES = path.join(__dirname, "fixtures/count-guard");

function materialise(name: string): string {
  const from = path.join(FIXTURES, name);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `count-guard-${name}-`));
  const copy = (source: string, target: string) => {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const nextSource = path.join(source, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(path.join(target, entry.name), { recursive: true });
        copy(nextSource, path.join(target, entry.name));
      } else if (entry.name.endsWith(".ts.txt")) {
        fs.copyFileSync(nextSource, path.join(target, entry.name.slice(0, -4)));
      } else {
        fs.copyFileSync(nextSource, path.join(target, entry.name));
      }
    }
  };
  copy(from, to);
  return to;
}

function run(name: string, allow: any[] = []) {
  return scan({ rootDir: materialise(name), roots: ["."], allow });
}

describe("the guarded-write check", () => {
  it("reports a plural write under a state guard whose count is never read", () => {
    const { findings } = run("caught-plural-guard");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
    expect(findings[0].fn).toBe("reopenCase");
    expect(findings[0].line).toBe(4);
  });

  it("accepts a conditional write filtered on the field it sets being absent", () => {
    const { findings } = run("out-of-scope-absent-guard");
    expect(findings).toHaveLength(0);
  });

  it("still reports an absent-field guard that does not name the field being written", () => {
    const { findings } = run("caught-absent-guard-other-field");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
  });

  it("still reports a guard that lists the states the field may be in", () => {
    const { findings } = run("caught-state-guard-in-list");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
  });

  it("still reports a write that only clears the field its guard requires to be absent", () => {
    const { findings } = run("caught-absent-guard-clears-field");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
  });

  it("does not let a log line stand in for reading the count", () => {
    const { findings } = run("caught-count-in-log");
    expect(findings).toHaveLength(1);
    expect(findings[0].line).toBe(4);
  });

  it("scopes the count to the call's own result, not the rest of the file", () => {
    const { findings } = run("caught-unrelated-count");
    expect(findings).toHaveLength(1);
    expect(findings[0].fn).toBe("claimFirst");
  });

  it("reads a state guard structurally, so version, lockedAt, stock and a date bound are visible", () => {
    const { findings } = run("caught-cas-fields");
    expect(findings).toHaveLength(5);
    for (const finding of findings) expect(finding.rule).toBe("A");
  });

  it("sees the calls inside a $transaction array, which have no await of their own", () => {
    const { findings } = run("caught-transaction-array");
    expect(findings).toHaveLength(1);
    expect(findings[0].model).toBe("orders");
  });

  it("follows every alias form a call can arrive through", () => {
    const { findings } = run("caught-aliases");
    // prisma["orders"], db.orders, a destructured model, a method pulled off the
    // model, and a bare return of the call.
    expect(findings).toHaveLength(5);
    for (const finding of findings) expect(finding.rule).toBe("A");
  });

  it("reports a singular write under a guard inside a catch that only logs", () => {
    const { findings } = run("caught-rule-b");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("B");
    expect(findings[0].caught).toContain("logger.error");
  });

  it("reports a write whose data records state even when the where is the id alone", () => {
    const { findings } = run("caught-stamp-write");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
  });

  it("leaves a selector-only write that records no state out of scope", () => {
    expect(run("out-of-scope-selector-only").findings).toHaveLength(0);
  });

  it("leaves a write whose count is read and acted on out of scope", () => {
    expect(run("out-of-scope-count-read").findings).toHaveLength(0);
  });

  it("leaves an unconditional write out of scope", () => {
    expect(run("out-of-scope-unconditional").findings).toHaveLength(0);
  });

  it("reads a .catch() chained onto the call as a swallowed failure, and a rethrow from it as one too", () => {
    const { findings } = run("caught-dot-catch");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("B");
    expect(findings[0].caught).toContain("logger.error");
  });

  it("does not report a catch that sets a flag a later condition acts on", () => {
    expect(run("out-of-scope-catch-flag-read").findings).toHaveLength(0);
  });

  it("still reports a flag whose only reader is a log line", () => {
    const { findings } = run("caught-catch-flag-log-read");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("B");
  });

  it("does not report a handler that answers the failure with a status", () => {
    const { findings } = run("out-of-scope-catch-flag-error-response");
    expect(findings).toHaveLength(0);
  });

  it("does not report a handler that logs and then answers with a status", () => {
    const { findings } = run("out-of-scope-catch-flag-logged-response");
    expect(findings).toHaveLength(0);
  });

  it("still reports a catch that sets a flag nothing reads", () => {
    const { findings } = run("caught-catch-flag-unread");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("B");
  });

  it("does not report a catch that records the failure and alerts a person", () => {
    expect(run("out-of-scope-catch-handles").findings).toHaveLength(0);
  });

  it("treats next(error) as a rethrow, not as a swallowed failure", () => {
    expect(run("out-of-scope-next-rethrow").findings).toHaveLength(0);
  });

  it("reports a state write that leaves out a field its value implies, as a pair to check", () => {
    const { state } = run("state-missing-field");
    expect(state).toHaveLength(1);
    expect(state[0].missing).toContain("refundNote null");
    // Nothing else in that function supplies the field, so the finding says so
    // rather than claiming it is absent.
    expect(state[0].needsPairCheck).toBe(true);
    expect(state[0].supplied).toBe("");
  });

  it("names the write that supplies the field when the transition is a pair", () => {
    const { state } = run("state-paired-transition");
    expect(state).toHaveLength(1);
    expect(state[0].supplied).toContain("refundedMinor at");
  });

  it("leaves a field-clearing write, another model's field and a computed value alone", () => {
    const { state } = run("state-out-of-scope");
    expect(state.filter((item: any) => item.missing)).toHaveLength(0);
    expect(state).toHaveLength(1);
    expect(state[0].unprovable).toContain("computed");
  });

  it("reports a branch that resets the flag it reads", () => {
    expect(run("caught-catch-flag-reset").findings).toHaveLength(1);
  });

  it("reports a branch that returns instead of recording", () => {
    expect(run("caught-catch-flag-bare-return").findings).toHaveLength(1);
  });

  it("reports a branch that resets the flag and returns it", () => {
    const { findings } = run("caught-catch-flag-reset-return");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("B");
  });

  it("still passes a branch that alerts a person, so the rule reports what is real", () => {
    expect(run("out-of-scope-catch-flag-alert").findings).toHaveLength(0);
  });

  it("fails an allow entry that matches no write", () => {
    const { problems } = run("inheritable-copy", [
      { rule: "A", file: "app/orders.ts", fn: "gone", stmt: "prisma.orders.updateMany({})", reason: "x" },
    ]);
    expect(problems.join("\n")).toContain("dead entry");
  });

  it("does not let an entry cover an identical call at another site", () => {
    const first = run("inheritable-copy");
    expect(first.findings).toHaveLength(2);
    const covered = first.findings.find((finding: any) => finding.fn === "releaseFirst");
    const { findings, problems } = run("inheritable-copy", [
      {
        rule: "A",
        file: covered.file,
        fn: covered.fn,
        stmt: covered.statement,
        reason: "deliberate here, and only here",
      },
    ]);
    expect(problems).toEqual([]);
    const unlisted = findings.filter((finding: any) => !finding.allow);
    expect(unlisted).toHaveLength(1);
    expect(unlisted[0].fn).toBe("releaseSecond");
  });

  it("has no dead or ambiguous entry in the repo's own allow-list", () => {
    // The self-check the check runs on itself: every entry must match exactly one
    // write in the tree it ships with.
    expect(scan().problems).toEqual([]);
  });
});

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

const { scan, blankStringsKeepingExpressions } = require("../../scripts/count-guard-check");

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

  it("does not let a log line stand in for reading the count", () => {
    const { findings } = run("caught-count-in-log");
    expect(findings).toHaveLength(1);
    expect(findings[0].fn).toBe("stampAbandoned");
  });

  it("does not let a log call stand in for reading the count when the count is the first argument", () => {
    expect(run("caught-count-in-log-argument").findings).toHaveLength(1);
  });

  it("does not treat handing the whole result to a log call as a read", () => {
    expect(run("caught-result-in-log").findings).toHaveLength(1);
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

  it("leaves a singular write whose only state is in its data out of rule B", () => {
    expect(run("out-of-scope-rule-b-data-only").findings).toHaveLength(0);
  });

  it("leaves a selector-only write that records no state out of scope", () => {
    expect(run("out-of-scope-selector-only").findings).toHaveLength(0);
  });

  it("reads a variable that holds the data side", () => {
    expect(run("data-from-variable").findings).toHaveLength(0);
  });

  it("reads a ternary data side, and still finds state in either branch", () => {
    expect(run("data-from-ternary").findings).toHaveLength(0);
    const { findings } = run("caught-ternary-state");
    expect(findings).toHaveLength(1);
    expect(findings[0].unreadable).toBeNull();
  });

  it("keeps a helper-guarded write with an unread count as a finding, and says what guards it", () => {
    const { findings } = run("caught-helper-guard-unread");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
    expect(findings[0].unreadable).toBeNull();
  });

  it("follows a spread, and still fails closed on one it cannot resolve", () => {
    const guarded = run("where-spread-guard").findings;
    expect(guarded).toHaveLength(1);
    expect(guarded[0].unreadable).toBeNull();
    expect(run("out-of-scope-spread-selector").findings).toHaveLength(0);
    const blind = run("caught-spread-unresolvable").findings;
    expect(blind).toHaveLength(1);
    expect(blind[0].unreadable).toBe("the where clause is not an object literal, a variable, or a helper this reader can follow");
  });

  it("follows a returned count one hop, and only when the caller reads it", () => {
    expect(run("out-of-scope-count-read-by-caller").findings).toHaveLength(0);
    expect(run("out-of-scope-transaction-count-read").findings).toHaveLength(0);
    expect(run("caught-returned-count-ignored").findings).toHaveLength(1);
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

  it("treats next(error) as a rethrow, not as a swallowed failure", () => {
    expect(run("out-of-scope-next-rethrow").findings).toHaveLength(0);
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

  it("names the second of two same-named closures, so each one can be listed", () => {
    const plain = run("same-name-twice");
    expect(plain.findings.map((finding: any) => finding.fn)).toEqual([
      "claimAndRestock#1",
      "claimAndRestock#2",
    ]);
    const covered = plain.findings[0];
    const { findings, problems } = run("same-name-twice", [
      { rule: "A", file: covered.file, fn: covered.fn, stmt: covered.statement, reason: "here, and only here" },
    ]);
    expect(problems).toEqual([]);
    const unlisted = findings.filter((finding: any) => !finding.allow);
    expect(unlisted).toHaveLength(1);
    expect(unlisted[0].fn).toBe("claimAndRestock#2");
  });

  it("fails an entry whose ordinal is stale", () => {
    const plain = run("same-name-twice");
    const { problems } = run("same-name-twice", [
      { rule: "A", file: plain.findings[0].file, fn: "claimAndRestock#3", stmt: plain.findings[0].statement, reason: "x" },
    ]);
    expect(problems.join("\n")).toContain("dead entry");
  });

  it("does not let an ordinal cover a write whose statement changed under it", () => {
    // The risk of a positional key: an edit that keeps the ordinal must not
    // inherit the old exemption. The statement is still part of the key, so the
    // entry goes dead and both writes stay unlisted.
    const plain = run("same-name-twice");
    const changed = plain.findings[0].statement.replace('status: "pending"', 'status: "processing"');
    const { findings, problems } = run("same-name-twice", [
      { rule: "A", file: plain.findings[0].file, fn: "claimAndRestock#1", stmt: changed, reason: "x" },
    ]);
    expect(problems.join("\n")).toContain("dead entry");
    expect(findings.filter((finding: any) => !finding.allow)).toHaveLength(2);
  });

  it("does not let template prose stand in for reading the count", () => {
    // The count is named only in a sentence. A sentence is data, and a mask that
    // keeps it readable lets prose answer for a read nobody took.
    const { findings } = run("caught-count-in-template-text");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
    expect(findings[0].fn).toBe("stampAbandoned");
  });

  it("keeps a count read inside a template expression, because an expression is code", () => {
    expect(run("out-of-scope-count-read-in-template-expression").findings).toHaveLength(0);
  });

  it("keeps the expression mask the same length and brace-balanced on a regex, an object literal and a nested template", () => {
    // A mask that loses a brace silently stops masking the rest of the file, and
    // every shape that does it lives inside an expression: a regex with `{` in
    // it, an object literal, a template inside a template. This file is where a
    // naive "keep everything from `${` to the next `}`" stops balancing, and it
    // is why the mask cannot be written by counting braces forwards.
    const source = fs.readFileSync(
      path.join(FIXTURES, "mask-template-expression/app/orders.ts.txt"),
      "utf8"
    );
    const masked = blankStringsKeepingExpressions(source);
    expect(masked).toHaveLength(source.length);
    expect(masked.split("\n")).toHaveLength(source.split("\n").length);
    let depth = 0;
    let lowest = 0;
    for (const c of masked) {
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth < lowest) lowest = depth;
      }
    }
    expect(depth).toBe(0);
    expect(lowest).toBe(0);
    // The expression is code and stays readable; the prose and the regex body do
    // not, and a `{` inside either one would be a brace the walker miscounts.
    expect(masked).toContain("written.count");
    expect(masked).toContain("JSON.stringify");
    expect(masked).not.toContain("rows, brace");
    expect(masked).not.toContain("\\{");
  });

  it("finds a write whose call sits inside a template expression", () => {
    // Call sites were read off the mask that blanks a template whole, so a write
    // written inside `${...}` did not exist as far as any rule was concerned.
    const { findings } = run("caught-write-in-template-expression");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("A");
    expect(findings[0].fn).toBe("stampAndLabel");
    // The line as well as the function: a case that pins length, rule and fn but
    // not where the finding sits would still pass if the reader started reporting
    // a different write in the same function.
    expect(findings[0].line).toBe(5);
  });

  it("does not turn a call written in template prose into a finding", () => {
    // The other direction: prose is text, and keeping expressions must not make
    // a call that was never written look written.
    expect(run("out-of-scope-write-in-template-text").findings).toHaveLength(0);
  });

  it("has no dead or ambiguous entry in the repo's own allow-list", () => {
    // The self-check the check runs on itself: every entry must match exactly one
    // write in the tree it ships with.
    expect(scan().problems).toEqual([]);
  });
});

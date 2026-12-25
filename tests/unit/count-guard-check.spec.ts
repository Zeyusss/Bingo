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

const { scan, report, entryFor, writeFnHashes, blankStringsKeepingExpressions, holdsAHigherBar, claimHashOf, resolvedReading, collectHelpers } = require("../../scripts/count-guard-check");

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

  it("sees a write written after a both-quote character class", () => {
    // The class is not a regex position the reader recognised, so the class was read as
    // code and the write after it was blanked as string text - a green run over a write
    // nobody could see. Nothing about the write changed here; only the reader did.
    const { findings } = run("caught-class-body");
    expect(findings).toHaveLength(1);
    expect(findings[0].fn).toBe("reopenCase");
    expect(findings[0].rule).toBe("A");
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

  it("reports a write whose model is a computed bracket instead of leaving it unscanned", () => {
    const { findings, state } = run("caught-computed-model");
    // One write, reported by both readers rather than by neither: the call site
    // and the declaration that pulled the method off the same unnamed model.
    expect(findings.map((finding: any) => finding.line).sort((a: number, b: number) => a - b)).toEqual([8, 14]);
    expect(findings.every((finding: any) => finding.rule === "A")).toBe(true);
    for (const finding of findings) {
      expect(finding.unreadable).toBe("the model is computed here, so this write cannot be read");
    }
    // The state reader sees the same write and says it cannot check it, instead
    // of failing to match and reporting nothing at all.
    expect(state).toHaveLength(1);
    expect(state[0].line).toBe(8);
    expect(state[0].unprovable).toBe("the model is computed here, so this write cannot be read");
  });

  it("leaves a computed bracket on something that is not a client out of scope", () => {
    const { findings, state } = run("out-of-scope-computed-bracket");
    expect(findings).toHaveLength(0);
    expect(state).toHaveLength(0);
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

  it("does not report a catch that sets a flag a later condition acts on", () => {
    expect(run("out-of-scope-catch-flag-read").findings).toHaveLength(0);
  });

  it("still reports a flag whose only reader is a log line", () => {
    const { findings } = run("caught-catch-flag-log-read");
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("B");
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

  it("reads a single-quoted state value, so a transition is not exempt by punctuation", () => {
    // Row 1296: the value reader matched a double-quoted literal only, so 'manual'
    // fell through as "computed here" and the write left the pairing check unread.
    // Punctuation is not meaning: both quote classes name the same value.
    const { state } = run("state-single-quoted");
    const missing = state.map((item: any) => `${item.fn} ${item.missing ?? item.unprovable}`).sort();
    expect(missing).toEqual([
      "closeAsRefunded writes orders.refundStatus \"refunded\" without refundedMinor set",
      "parkForAPerson writes orders.refundStatus \"manual\" without refundOwedMinor set",
    ]);
    // The third write sets 'pending', which is not a transition, so it is read and
    // then left alone rather than reported.
    expect(state.some((item: any) => item.fn === "backToWaiting")).toBe(false);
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

  it("reports a helper whose returned data spreads something, instead of dropping the spread", () => {
    const { findings } = run("caught-helper-data-spread");
    const byFn: any = Object.fromEntries(findings.map((finding: any) => [finding.fn, finding]));
    // Both writes are findings: a spread is not a way to leave the rule.
    expect(Object.keys(byFn).sort()).toEqual(["mark", "stamp"]);
    // The spread is what cannot be read, and the reason says so instead of
    // claiming the data is not a helper call when it plainly is one.
    expect(byFn.mark.unreadable).toBe(
      "the data comes from a helper whose returned object spreads something this reader cannot see"
    );
    // A helper that writes its keys out is still read, so the report is about the
    // spread and not about helpers.
    expect(byFn.stamp.unreadable).toBeFalsy();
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

  // The statement key pins the write and cannot see the function around it: a
  // step added above the write leaves every character of the statement alone.
  // That is how the payment.ts entry survived - the write never changed and the
  // Redis TTL extension above it did, which turned "a miss leaves the old
  // window, which is the safe direction" into a false statement while the entry
  // kept matching. So an entry carries a hash of the function it was written
  // about, and the hash is the thing that has to be regenerated.
  it("fails an entry whose function changed since its reason was written", () => {
    const root = materialise("caught-plural-guard");
    const first = scan({ rootDir: root, roots: ["."], allow: [] });
    const finding = first.findings[0];
    const entry = {
      rule: finding.rule,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.statement,
      reason: "deliberate here, and only here",
      fnHash: finding.fnHash,
      claimHash: claimHashOf("deliberate here, and only here", finding.resolvedReading),
    };
    // As written, the entry matches its function and says nothing.
    expect(scan({ rootDir: root, roots: ["."], allow: [entry] }).problems).toEqual([]);

    const file = path.join(root, finding.file);
    const source = fs.readFileSync(file, "utf8");
    // One statement added inside the function, above the write. The statement
    // text is byte-identical, so only the function hash can notice this.
    fs.writeFileSync(file, source.replace("=> {\n", "=> {\n  const probe = 1;\n"));

    const after = scan({ rootDir: root, roots: ["."], allow: [entry] });
    expect(after.findings[0].statement).toBe(finding.statement);
    expect(after.problems.join("\n")).toContain("stale entry");
  });

  // A guard value is the most likely thing to change in a money-adjacent where,
  // and the statement key cannot see it when the value sits in a read above the
  // write. Neither could the hash while string contents were blanked: this tree
  // turned role: "admin" into role: "seller" and the run stayed green, with the
  // reason still describing the admin read.
  it("fails an entry whose guard value changed inside the function", () => {
    const root = materialise("caught-guard-value-in-read");
    const first = scan({ rootDir: root, roots: ["."], allow: [] });
    const finding = first.findings[0];
    const entry = {
      rule: finding.rule,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.statement,
      reason: "deliberate here, and only here",
      fnHash: finding.fnHash,
      claimHash: claimHashOf("deliberate here, and only here", finding.resolvedReading),
    };
    expect(scan({ rootDir: root, roots: ["."], allow: [entry] }).problems).toEqual([]);

    const file = path.join(root, finding.file);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('role: "admin"', 'role: "seller"'));

    const after = scan({ rootDir: root, roots: ["."], allow: [entry] });
    // The write itself did not move: only the read above it did.
    expect(after.findings[0].statement).toBe(finding.statement);
    expect(after.problems.join("\n")).toContain("stale entry");
  });

  // The other direction, and the reason the hash is taken over the masked body:
  // a comment is not a change in behaviour, and an entry that failed on one
  // would be regenerated without being read.
  it("does not call an entry stale when only a comment changed", () => {
    const root = materialise("caught-plural-guard");
    const first = scan({ rootDir: root, roots: ["."], allow: [] });
    const finding = first.findings[0];
    const entry = {
      rule: finding.rule,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.statement,
      reason: "deliberate here, and only here",
      fnHash: finding.fnHash,
      claimHash: claimHashOf("deliberate here, and only here", finding.resolvedReading),
    };
    const file = path.join(root, finding.file);
    const source = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, source.replace("=> {\n", "=> {\n  // a note about the guard\n"));

    expect(scan({ rootDir: root, roots: ["."], allow: [entry] }).problems).toEqual([]);
  });

  // The claim hash: what the reason actually rests on. fnHash covers the function body and cannot
  // see a helper the where is built from, so a helper losing an arm left the entry green - the
  // blind spot this closes. It covers the reason too, because a hash that skipped it would let an
  // entry's justification be rewritten under a stable hash.
  it("moves the claim hash when the reason changes and the code does not", () => {
    const root = materialise("caught-plural-guard");
    const finding = scan({ rootDir: root, roots: ["."], allow: [] }).findings[0];
    const entry = {
      rule: finding.rule,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.statement,
      reason: "deliberate here, and only here",
      fnHash: finding.fnHash,
      claimHash: claimHashOf("deliberate here, and only here", finding.resolvedReading),
    };
    expect(scan({ rootDir: root, roots: ["."], allow: [entry] }).problems).toEqual([]);

    const rewritten = { ...entry, reason: "deliberate here, and only here, because it is safe" };
    expect(scan({ rootDir: root, roots: ["."], allow: [rewritten] }).problems.join("\n")).toContain(
      "claim moved"
    );
  });

  it("moves the claim hash when a helper the statement calls changes", () => {
    // The reading is the resolved text of every helper the statement calls. Two bodies for one
    // name is the unreadable case, so this builds the map by hand rather than through the scanner.
    const helpers = new Map([["guardFor", { bodies: new Set(["() => ({ status: 'open' })"]), aliases: new Set() }]]);
    const before = resolvedReading("prisma.orders.updateMany({ where: guardFor() })", helpers);
    expect(before.missing).toEqual([]);
    const first = claimHashOf("a reason", before.text);

    helpers.set("guardFor", { bodies: new Set(["() => ({ status: 'open', kind: 'probe' })"]), aliases: new Set() });
    const after = resolvedReading("prisma.orders.updateMany({ where: guardFor() })", helpers);
    expect(claimHashOf("a reason", after.text)).not.toBe(first);
  });

  it("resolves an arrow whose return type is written down", () => {
    // The matcher looked for `=>` directly after the parameters, so a return type made the helper
    // invisible: helperBody returned null, the alias followed into nothing, and every entry resting
    // on it became unreadable. That is not hypothetical - annotating withNotDeleted's return type
    // turned three green entries into three PROBLEMs, and a guard whose reading depends on a
    // signature being inferred breaks the first time somebody writes one down.
    const annotated = collectHelpers([
      { source: "export const guardFor = (id: string): Record<string, any> => ({ id });" },
    ]);
    const plain = collectHelpers([{ source: "export const guardFor = (id: string) => ({ id });" }]);
    const statement = "prisma.orders.updateMany({ where: guardFor(id) })";

    expect(resolvedReading(statement, annotated).missing).toEqual([]);
    expect(resolvedReading(statement, annotated).text).toBe(resolvedReading(statement, plain).text);
  });

  it("refuses to hash a reading it could not resolve", () => {
    // Two bodies for one name: the reader will not choose, so there is no reading to hash. A
    // marker would let an unreadable entry look settled.
    const helpers = new Map([
      ["guardFor", { bodies: new Set(["() => ({ a: 1 })", "() => ({ b: 2 })"]), aliases: new Set() }],
    ]);
    const reading = resolvedReading("prisma.orders.updateMany({ where: guardFor() })", helpers);
    expect(reading.missing).toEqual(["guardFor"]);
    expect(reading.text).toBe("");
  });

  // The ratchet, from the run side rather than the reading side: a reading that does not resolve
  // gets no claim hash, and an entry in that state that was readable when this landed is a failure
  // without --strict. The grandfathered branch cannot be reached from a fixture at all, because it
  // needs a key in UNREADABLE_AT_LANDING - that one stays a reading.
  it("fails an entry whose reading stops resolving, even without --strict", () => {
    // The fourth state, which had no case: a helper with two bodies is a reading the scanner will
    // not choose, so an entry that was readable when the claim hash landed is a hole widening
    // rather than a hash moving - and it is refused without --strict, which is the whole point.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "count-guard-unreadable-"));
    fs.mkdirSync(path.join(root, "app"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "app", "orders.ts"),
      'const guardFor = () => ({ refundStatus: "manual_pending" });\n' +
        "export const reopenCase = async (tx: any, orderCase: { orderId: string }) => {\n" +
        "  await tx.orders.updateMany({ where: { id: orderCase.orderId, ...guardFor() }, data: { refundStatus: null } });\n" +
        "};\n"
    );
    const finding = scan({ rootDir: root, roots: ["app"], allow: [] }).findings[0];
    const entry = {
      rule: finding.rule,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.statement,
      reason: "deliberate here",
      fnHash: finding.fnHash,
      claimHash: null,
    };
    // Readable first, so what fails below is the reading and not a missing hash. The hash is taken
    // over the reading the scan resolved, so a hash over anything else reds here as "claim moved".
    const readable = { ...entry, claimHash: claimHashOf("deliberate here", finding.resolvedReading) };
    expect(scan({ rootDir: root, roots: ["app"], allow: [readable] }).problems).toEqual([]);

    // A second body for the same name, in another scanned file: the reader will not choose.
    fs.writeFileSync(path.join(root, "app", "other.ts"), 'const guardFor = () => ({ refundStatus: "other" });\n');
    const problems = scan({ rootDir: root, roots: ["app"], allow: [entry] }).problems.join("\n");
    expect(problems).toContain("unreadable entry");
    expect(problems).toContain("the grandfather list only shrinks");
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The blanking in calledHelpers, both halves. A helper named inside a message is not a call:
  // hashing it would pin the entry to a helper the write never touches, and renaming that helper
  // would move a claim about this one. A call inside another call is a call, and the reading rests
  // on it. Reverting the blanking reds the first assertion and leaves the second green.
  it("does not read a helper name out of a message, and does read a nested call", () => {
    const root = materialise("quoted-helper-name");
    const finding = scan({ rootDir: root, roots: ["."], allow: [] }).findings[0];
    // The real call in the where is in the reading.
    expect(finding.resolvedReading).toContain("guardFor=");

    const helpers = new Map([["guardFor", { bodies: new Set(["() => ({ a: 1 })"]), aliases: new Set() }]]);
    // A where that only mentions the name in a message has no reading at all.
    const quoted = resolvedReading('prisma.orders.updateMany({ where: { note: "call guardFor() here" } })', helpers);
    expect(quoted.text).toBe("");
    expect(quoted.missing).toEqual([]);
    // A call inside another call still counts.
    const nested = resolvedReading("prisma.orders.updateMany({ where: idOnly(other(guardFor())) })", helpers);
    expect(nested.text).toContain("guardFor=");
  });

  it("refuses a claim hash on an entry whose reading does not resolve", () => {
    const root = materialise("unreadable-helper-reading");
    const finding = scan({ rootDir: root, roots: ["."], allow: [] }).findings[0];
    const entry = {
      rule: finding.rule,
      file: finding.file,
      fn: finding.fn,
      stmt: finding.statement,
      reason: "ok",
      fnHash: finding.fnHash,
      claimHash: "0000000000000000",
    };
    const result = scan({ rootDir: root, roots: ["."], allow: [entry] });
    expect(result.problems.join("\n")).toContain("claim hash on an unreadable entry");
  });

  it("carries a claim hash on every entry in the repo's own allow-list", () => {
    expect(scan().allow.filter((entry: any) => !entry.claimHash)).toEqual([]);
  });

  it("carries a function hash on every entry in the repo's own allow-list", () => {
    // The mechanism is only as good as its coverage: an entry that omits the
    // hash is back to the statement-only key, which is what failed.
    expect(scan().allow.filter((entry: any) => !entry.fnHash)).toEqual([]);
  });

  it("marks a reason that calls the miss safe, without failing it", () => {
    // Printed next to its function so the next reader checks the sentence
    // against the code. Not a failure: the sweepAbandonedOrders entry says the
    // same thing and holds up.
    expect(holdsAHigherBar("A miss leaves the intent, which is the safe direction.")).toBe(true);
    expect(holdsAHigherBar("A miss means there were none.")).toBe(false);
  });

  it("holds the real tree to the statements its entries name, and reds when one names a statement that is not there", () => {
    // The gap this case fills, in the words of the title above it: two cases in this file call
    // `scan()` and then count `allow`, which reads the list and never looks at what the list points
    // at. A cut that changed a pinned statement and left its entry behind passed all of them and met
    // the red in CI (#2733). So this scans the real tree with the script's own roots - not a copy of
    // them in the spec, which would drift - and asserts the two things the command line decides on.
    const real = scan();
    expect(real.problems).toEqual([]);
    const quiet = jest.spyOn(console, "log").mockImplementation(() => {});
    let code: number;
    try {
      code = report(real, { strict: true });
    } finally {
      quiet.mockRestore();
    }
    expect(code).toBe(0);

    // And the control, because a case that only passes on a clean tree cannot tell a scan from a
    // count: an entry naming a statement that exists nowhere must be reported as dead. Without this
    // half, `problems` empty would also be true of a scan that found nothing at all.
    const dead = { ...real.allow[0], stmt: "a statement that exists nowhere in this tree" };
    const probed = scan({ allow: [...real.allow, dead] });
    expect(probed.problems.join("\n")).toContain(dead.file);
    expect(probed.problems.join("\n")).toMatch(/dead entry: .* matches no finding/);
  });

  it("has no dead or ambiguous entry in the repo's own allow-list", () => {
    // The self-check the check runs on itself: every entry must match exactly one
    // write in the tree it ships with.
    expect(scan().problems).toEqual([]);
  });
});

describe("the hash writer", () => {
  const script = path.join(__dirname, "../../scripts/count-guard-check.js");
  const copy = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "count-guard-writer-"));
    const file = path.join(dir, "count-guard-check.js");
    fs.writeFileSync(file, fs.readFileSync(script, "utf8"));
    return file;
  };

  // The walk pairs the nth block with the nth entry and stops when either list
  // runs out, so a block it never visited used to be reported as success: the
  // reviewer malformed the LAST block's opening line and got exit 0 with "fn
  // hashes: 0 of 45 entries written". Every earlier block is caught by the file
  // and fn check; the last one has nothing after it to disagree with.
  it("refuses to write when it has not paired every entry", () => {
    const source = fs.readFileSync(script, "utf8");
    const start = source.indexOf("const ALLOW = [");
    const end = source.indexOf("\n];", start);
    const list = source.slice(start, end);

    // The walk stops when the file or the entry list runs out. A file that ends
    // one block early is the shape the reviewer found: 44 entries paired, the
    // 45th never visited, and the run used to report success and write anyway.
    const file = copy();
    const last = list.lastIndexOf("\n  {\n");
    const short = source.slice(0, start) + list.slice(0, last) + "\n];\n";
    fs.writeFileSync(file, short);
    expect(() => writeFnHashes({ file })).toThrow(/paired \d+ of \d+ entries/);
    expect(fs.readFileSync(file, "utf8")).toBe(short);

    // The other shape of the same defect: a block whose opening line is not
    // exactly "  {" is skipped, and the pairing goes out of step. That one was
    // already caught by the file and fn check, and it still has to be.
    const other = copy();
    const broken = source.slice(0, start) + list.slice(0, last) + "\n  { \n" + list.slice(last + 5) + source.slice(end);
    fs.writeFileSync(other, broken);
    expect(() => writeFnHashes({ file: other })).toThrow(/out of step|paired \d+ of \d+ entries/);
    expect(fs.readFileSync(other, "utf8")).toBe(broken);
  });

  it("writes nothing and says nothing changed when every hash is current", () => {
    const file = copy();
    const before = fs.readFileSync(file, "utf8");
    expect(() => writeFnHashes({ file })).not.toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  // The floor, and the reason it is the entries rather than a count of files: a
  // scan that read nothing still pairs every block, writes nothing for every
  // entry and reports "fn hashes: 0 of 45 entries written" with exit 0 over a
  // tree it never opened. An entry with no finding is one whose hash this run
  // would leave exactly as it is, so the writer refuses instead of pairing it.
  it("refuses to write when the scan matched no entry at all", () => {
    const file = copy();
    const before = fs.readFileSync(file, "utf8");
    const cwd = process.cwd();
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "count-guard-empty-"));
    try {
      process.chdir(empty);
      expect(() => writeFnHashes({ file })).toThrow(/matched 0 of \d+ entries/);
    } finally {
      process.chdir(cwd);
    }
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  // Row 1449. An allow-listed write whose where this reader cannot read stayed
  // silent in the text run, which is the form CI runs: "cannot read:" printed only
  // for unlisted findings, so the entry's reason was the only record of the guard
  // and nothing said so. The run now says it, and still exits 0.
  describe("an allow-listed statement the reader cannot read", () => {
    const capture = (allow: any[], strict: boolean) => {
      const root = materialise("caught-spread-unresolvable");
      const result = scan({ rootDir: root, roots: ["."], allow });
      const lines: string[] = [];
      const spy = jest.spyOn(console, "log").mockImplementation((...args: any[]) => {
        lines.push(args.join(" "));
      });
      let code: number;
      try {
        code = report(result, { strict });
      } finally {
        spy.mockRestore();
      }
      return { out: lines.join("\n"), code };
    };
    const entryFor = () => {
      const finding = scan({ rootDir: materialise("caught-spread-unresolvable"), roots: ["."], allow: [] }).findings[0];
      return {
        rule: finding.rule,
        file: finding.file,
        fn: finding.fn,
        stmt: finding.statement,
        reason: "deliberate here, and only here",
        fnHash: finding.fnHash,
        claimHash: claimHashOf("deliberate here, and only here", finding.resolvedReading),
      };
    };

    it("is named on the entry and counted in the summary, with the exit code unchanged", () => {
      const { out, code } = capture([entryFor()], true);
      expect(out).toContain("cannot read: the where clause is not an object literal, a variable, or a helper this reader can follow");
      expect(out).toContain("allowed but unreadable: 1");
      expect(out).toContain("reason: deliberate here, and only here");
      expect(code).toBe(0);
    });

    it("says nothing about unreadable when every allowed statement was read", () => {
      const root = materialise("caught-plural-guard");
      const finding = scan({ rootDir: root, roots: ["."], allow: [] }).findings[0];
      const entry = { rule: finding.rule, file: finding.file, fn: finding.fn, stmt: finding.statement, reason: "ok", fnHash: finding.fnHash, claimHash: claimHashOf("ok", finding.resolvedReading) };
      const lines: string[] = [];
      const spy = jest.spyOn(console, "log").mockImplementation((...args: any[]) => {
        lines.push(args.join(" "));
      });
      try {
        report(scan({ rootDir: root, roots: ["."], allow: [entry] }), { strict: true });
      } finally {
        spy.mockRestore();
      }
      const out = lines.join("\n");
      expect(out).toContain("allowed but unreadable: 0");
      expect(out).not.toContain("cannot read:");
    });
  });
});

// The gate that refuses must be satisfiable from its own output. An unlisted finding is a write
// somebody has to allow-list, the entry is keyed on the statement, and the two hashes are what
// the gate holds the entry to - so the run has to print the statement in full, under the key's
// own name, with the hashes beside it. fnHash is known at scan time. claimHash is a hash of the
// reason, which is why the mode that prints an entry asks for the sentence instead of printing a
// placeholder: a placeholder reds the gate on its next run saying the claim moved.
describe("an unlisted finding, and the entry that would satisfy the gate", () => {
  const root = () => materialise("caught-plural-guard");

  it("prints the statement under the entry's own key, with the function hash", () => {
    const result = scan({ rootDir: root(), roots: ["."], allow: [] });
    const finding = result.findings[0];
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((...args: any[]) => {
      lines.push(args.join(" "));
    });
    try {
      report(result, { strict: true });
    } finally {
      spy.mockRestore();
    }
    const out = lines.join("\n");
    expect(out).toContain(`stmt: ${finding.statement}`);
    expect(out).toMatch(/fnHash: [0-9a-f]{16}/);
  });

  it("prints an entry whose round trip through the scan produces no problems", () => {
    // The instrument checking its own output: the entry is built from the finding, and the
    // only thing that can show it is right is the same scan reading it back.
    const first = scan({ rootDir: root(), roots: ["."], allow: [] });
    const entry = entryFor(first.findings[0], "the count is read by the caller, not by this statement");
    const second = scan({ rootDir: root(), roots: ["."], allow: [entry] });
    expect(second.problems).toEqual([]);
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0].allow).toBeTruthy();
  });

  it("refuses an entry whose reason is empty or only whitespace, which is the one field it cannot omit", () => {
    // The reason is the only record of why an allow-listed write is safe, and it sits inside
    // `claimHash` - so an entry with no reason hashes the empty string and round-trips through the
    // claim check without a word, which is why the reason has a refusal of its own rather than
    // being left to the hash. Nothing in this file built a reasonless entry, so deleting that
    // refusal left the spec green: this case is what holds it.
    const finding = scan({ rootDir: root(), roots: ["."], allow: [] }).findings[0];
    const base = { rule: finding.rule, file: finding.file, fn: finding.fn, stmt: finding.statement, fnHash: finding.fnHash };
    for (const reason of ["", "   "]) {
      const entry = { ...base, reason, claimHash: claimHashOf(reason, finding.resolvedReading) };
      const { problems } = scan({ rootDir: root(), roots: ["."], allow: [entry] });
      expect(problems).toEqual([`entry without a reason: ${finding.file} in ${finding.fn}`]);
    }
  });

});

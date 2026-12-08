// The money-figure rule is proved by fixtures, not by the tree it reads.
//
// Each tree under fixtures/money-figure is a shape the checker has to get right:
// either it must report the derivation, or it must say why the derivation is out of
// scope. The fixtures carry a .txt suffix on top of their real extension so the real
// scan never reads them - every tree here is deliberately the shape a test should
// not have, and a finding inside one is the rule working.
//
// The last cases are about the allow-list rather than about a derivation: an entry
// that matches nothing fails the run, a stale hash fails the run, a known-defect
// entry has to name the function that owns the figure, a reason has to say what the
// selection cannot see, and one entry does not cover the same shape at another site.
import fs from "fs";
import os from "os";
import path from "path";

const { scan, report, holdsAMoneyBar, ENUMERATED } = require("../../scripts/money-figure-check");

const FIXTURES = path.join(__dirname, "fixtures/money-figure");

function materialise(name: string): string {
  const from = path.join(FIXTURES, name);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `money-figure-${name}-`));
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

const REASON =
  "No function owns the sum of one entry type here, and the row list above it already names the rows, so the rows this selection cannot see are the ones a new value of the column would add.";

function entryFor(finding: any, extra: any = {}) {
  return {
    rule: finding.rule,
    file: finding.file,
    fn: finding.fn,
    stmt: finding.statement,
    fnHash: finding.fnHash,
    reason: REASON,
    ...extra,
  };
}

describe("the money-figure check", () => {
  it("reports a helper that sums one entry type against a literal", () => {
    const findings = run("caught-arrow-balance").findings;
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("M1");
    expect(findings[0].fn).toBe("balance");
    expect(findings[0].selections.map((s: any) => s.property).sort()).toEqual(["direction", "entryType"]);
    expect(findings[0].assertedAt).toHaveLength(1);
  });

  it("reports a chain inside the assertion, where nothing is named", () => {
    const findings = run("caught-inline-chain").findings;
    expect(findings).toHaveLength(1);
    expect(findings[0].fn).toBe("it(sums the reversals)");
    expect(findings[0].selections[0]).toEqual({ property: "entryType", value: '"sale_reversal"', literal: "sale_reversal" });
  });

  it("follows a figure that was named one line up and asserted as an identifier", () => {
    const findings = run("caught-named-figure").findings;
    expect(findings).toHaveLength(1);
    expect(findings[0].selections[0].property).toBe("status");
    expect(findings[0].selections[0].value).toBe('"Paid"');
  });

  it("reports two figures in one test as two findings, because two sums are two figures", () => {
    const findings = run("caught-two-figures-one-test").findings;
    expect(findings).toHaveLength(2);
    expect(findings.map((finding: any) => finding.assertedAt[0]).sort()).toEqual([5, 6]);
  });

  it("does not report a sum over every row: an unexpected row changes the number and the assertion fails", () => {
    expect(run("out-of-scope-whole-set-sum").findings).toHaveLength(0);
  });

  it("does not report a sum over a response payload", () => {
    expect(run("out-of-scope-response-payload").findings).toHaveLength(0);
  });

  it("does not report a figure that comes from the function that owns it", () => {
    expect(run("out-of-scope-owner-call").findings).toHaveLength(0);
  });

  it("does not report a hand figure compared against another figure rather than a literal", () => {
    expect(run("out-of-scope-no-literal").findings).toHaveLength(0);
  });

  it("does not report a selection that never becomes a figure", () => {
    expect(run("out-of-scope-filter-only").findings).toHaveLength(0);
  });

  it("reads only the columns on its list, so a column outside it is out of scope", () => {
    expect(run("out-of-scope-other-column").findings).toHaveLength(0);
    expect(ENUMERATED.has("currency")).toBe(false);
    expect(ENUMERATED.has("entryType")).toBe(true);
  });

  it("keeps a whole-set sum out of scope while catching the selection beside it", () => {
    const findings = run("caught-two-figures-one-test").findings;
    expect(findings.every((finding: any) => finding.selections[0].property === "status")).toBe(true);
  });
});

describe("the allow-list", () => {
  it("covers a listed derivation and reports the rest", () => {
    const first = run("caught-arrow-balance").findings[0];
    const result = run("caught-arrow-balance", [entryFor(first)]);
    expect(result.counts).toEqual({ found: 1, argued: 1, knownDefect: 0, unlisted: 0, byRule: { M1: 1 } });
    expect(result.problems).toEqual([]);
  });

  it("does not let one entry cover the same shape at another site", () => {
    const findings = run("inheritable-copy").findings;
    expect(findings).toHaveLength(2);
    const result = run("inheritable-copy", [entryFor(findings[0])]);
    expect(result.counts.argued).toBe(1);
    expect(result.counts.unlisted).toBe(1);
  });

  it("fails on an entry that matches nothing", () => {
    const first = run("caught-arrow-balance").findings[0];
    const result = run("caught-arrow-balance", [entryFor(first, { stmt: "a statement that is not in the tree" })]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/dead entry/);
    expect(result.counts.unlisted).toBe(1);
  });

  it("fails on an entry whose derivation changed since the reason was written", () => {
    const first = run("caught-arrow-balance").findings[0];
    const result = run("caught-arrow-balance", [entryFor(first, { fnHash: "0000000000000000" })]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/stale entry/);
  });

  it("requires a known-defect entry to name the function that owns the figure", () => {
    const first = run("caught-arrow-balance").findings[0];
    const result = run("caught-arrow-balance", [entryFor(first, { knownDefect: true })]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/without shouldCall/);
    expect(result.counts.knownDefect).toBe(1);
  });

  it("requires a reason that says what the selection cannot see", () => {
    const first = run("caught-arrow-balance").findings[0];
    const result = run("caught-arrow-balance", [entryFor(first, { reason: "fine" })]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/reason too thin/);
    expect(holdsAMoneyBar(REASON)).toBe(true);
    expect(holdsAMoneyBar("fine")).toBe(false);
  });

  it("exits 1 on an unlisted finding only when --strict is on, and on a broken list either way", () => {
    const quiet = jest.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const listed = run("caught-arrow-balance", [entryFor(run("caught-arrow-balance").findings[0])]);
      expect(report(listed, { strict: true })).toBe(0);
      const unlisted = run("caught-arrow-balance");
      expect(report(unlisted, {})).toBe(0);
      expect(report(unlisted, { strict: true })).toBe(1);
      const broken = run("caught-arrow-balance", [entryFor(unlisted.findings[0], { stmt: "gone" })]);
      expect(report(broken, {})).toBe(1);
    } finally {
      quiet.mockRestore();
    }
  });
});

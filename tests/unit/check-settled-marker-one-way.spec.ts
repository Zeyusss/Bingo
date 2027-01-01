// The settled-marker rule is proved by fixtures, not by the tree it reads.
//
// Each tree under fixtures/settled-marker is a shape the check has to get right: either
// it must report the write, or it must say why the write is out of scope. The fixtures
// carry a .txt suffix on top of their real extension so the real scan never reads them -
// every caught tree here is deliberately a write that must not exist, and a finding
// inside one is the rule working.
//
// The last cases are about the allow-list rather than about a write: an entry that
// matches nothing fails the run, one entry does not cover a second write in the same
// function, and the two entries the real tree carries are held to the statements they
// name, so an edit to either write shows up as a dead entry instead of as silence.
import fs from "fs";
import os from "os";
import path from "path";

const { scan, report, ALLOW, FIELD } = require("../../scripts/check-settled-marker-one-way");

const FIXTURES = path.join(__dirname, "fixtures/settled-marker");

function materialise(name: string): string {
  const from = path.join(FIXTURES, name);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `settled-marker-${name}-`));
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name.endsWith(".ts.txt") ? entry.name.slice(0, -4) : entry.name);
    fs.copyFileSync(source, target);
  }
  return to;
}

function run(name: string, allow: any[] = []) {
  return scan({ rootDir: materialise(name), roots: ["."], allow });
}

const REASON =
  "A second writer would let the figure be raised for money that did not move, which is the latching shape the per-case reopen refusal exists to survive.";

function entryFor(finding: any, extra: any = {}) {
  return { rule: finding.rule, file: finding.file, fn: finding.fn, stmt: finding.stmt, reason: REASON, ...extra };
}

describe("the settled-marker check", () => {
  it("reads the field it is named for, so a rename cannot leave it scanning nothing", () => {
    expect(FIELD).toBe("refundSettledMinor");
    expect(ALLOW.length).toBeGreaterThan(0);
    for (const entry of ALLOW) {
      expect(entry.file).toMatch(/^apps\//);
      // The writers, named. Two of them own the column's direction - the marker rises through
      // settledMarkerFor and falls through the lowering - and the closes are the third kind (row
      // 4,439): an order that ends with a refund the row itself records keeps it priced, and that
      // figure has to reach the marker or every reader that prices a payout reads zero. Each close
      // has its own entry with its own argument, so a fourth kind of writer still lands here as a
      // name this list does not carry.
      expect([
        "settledMarkerFor",
        "lowerSettledMarkerForFailedRefund",
        "reopenCase",
        "closeLostChargeback",
        "settleManualRefund",
        "decideCase",
        "cancelOrderClaim",
      ]).toContain(entry.fn);
      expect(entry.reason.length).toBeGreaterThan(80);
    }
  });

  it("reports a write handed to a helper that performs it", () => {
    // The blind spot this cut found: the data object is built at the call site, but the call that
    // writes it is `recordOrderEvent` rather than `updateMany`, and the scan walked up to that call,
    // found a name it did not know, and stopped. The tree carried ten writes and the scan reported
    // nine - and the missing one was a money write in the arm this cut exists for.
    const result = run("caught-through-helper");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("recordOrderEvent via data");
    expect(result.findings[0].fn).toBe("closeTheArm");
  });

  it("lets one entry cover two arms of one statement, and reds when a third appears", () => {
    // Two arms of one `data` object are one statement, so separate entries cannot be written for
    // them - the second entry would match the same statement and the first would answer for both.
    // The entry declares how many it covers instead, which is the shape the refundedMinor census
    // already uses, and a statement that grows a third write still fails.
    const result = run("two-writes-one-statement");
    expect(result.findings).toHaveLength(2);
    const entry = entryFor(result.findings[0], { count: 2 });
    expect(scan({ rootDir: materialise("two-writes-one-statement"), roots: ["."], allow: [entry] }).problems).toEqual(
      [],
    );
    const oneOnly = entryFor(result.findings[0], { count: 1 });
    const strict = scan({ rootDir: materialise("two-writes-one-statement"), roots: ["."], allow: [oneOnly] });
    expect(strict.problems.join(" ")).toContain("declares 1");
  });

  it("reports a decrement in the data of a write", () => {
    const result = run("caught-operator-decrement");
    expect(result.problems).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("operator decrement");
    expect(result.findings[0].fn).toBe("lowerTheMarker");
  });

  it("reports a plain value in the data of a write", () => {
    const result = run("caught-inline-value");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("updateMany via data");
  });

  it("reports a patch built in a variable and passed as data", () => {
    const result = run("caught-via-variable");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("updateMany via data");
  });

  it("reports a patch spread into the data the call builds", () => {
    const result = run("caught-via-spread");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("updateMany via data spread");
  });

  it("reports an increment through the raw command path", () => {
    const result = run("caught-raw-inc");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("$runCommandRaw via updates");
  });

  it("reports a quoted key, which a grep would miss", () => {
    const result = run("caught-string-key");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("updateMany via data");
  });

  it("reports a function that returns the patch its callers spread", () => {
    const result = run("caught-returned-patch");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].how).toBe("returned patch");
  });

  it("does not report a select", () => {
    expect(run("out-of-scope-select").findings).toEqual([]);
  });

  it("does not report a value handed to a function that does not write", () => {
    expect(run("out-of-scope-read-argument").findings).toEqual([]);
  });

  it("does not report a data-shaped object bound to a variable that never reaches a write", () => {
    // A mention, not a write. The reviewer's mutation was this shape, and it is the case
    // that says the rule reads the act rather than the word: the property is named, it is
    // under a `data` key, and nothing ever writes with it.
    expect(run("out-of-scope-bound-mention").findings).toEqual([]);
  });

  it("passes a write the allow-list names, and fails the same tree without the entry", () => {
    const allowed = run("caught-inline-value", []);
    expect(allowed.findings).toHaveLength(1);
    const entry = entryFor(allowed.findings[0]);
    const covered = run("caught-inline-value", [entry]);
    expect(covered.findings.filter((finding: any) => !finding.allow)).toEqual([]);
    expect(report(covered, { strict: true })).toBe(0);
    expect(report(allowed, { strict: true })).toBe(1);
    // Advisory by default: the same unlisted write is a print, not a failure.
    expect(report(allowed, { strict: false })).toBe(0);
  });

  it("fails the run when an entry matches no write, so an edited statement cannot pass as silence", () => {
    const result = run("caught-inline-value", [
      { rule: "SM1", file: "writer.ts", fn: "zeroTheMarker", stmt: "a statement that is not there", reason: REASON },
    ]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("matches no write");
    expect(report(result, { strict: false })).toBe(1);
  });

  it("does not let one entry cover a second write in the same function", () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "settled-marker-two-writes-"));
    fs.writeFileSync(
      path.join(tree, "writer.ts"),
      [
        "export const twoWrites = async (tx: any, orderId: string) => {",
        "  await tx.orders.updateMany({ where: { id: orderId }, data: { refundSettledMinor: 0 } });",
        "  await tx.orders.updateMany({ where: { id: orderId }, data: { refundSettledMinor: { decrement: 100 } } });",
        "};",
      ].join("\n")
    );
    const first = scan({ rootDir: tree, roots: ["."], allow: [] });
    expect(first.findings).toHaveLength(2);
    const covered = scan({ rootDir: tree, roots: ["."], allow: [entryFor(first.findings[0])] });
    const unlisted = covered.findings.filter((finding: any) => !finding.allow);
    expect(unlisted).toHaveLength(1);
    expect(unlisted[0].how).toBe("operator decrement");
    expect(report(covered, { strict: true })).toBe(1);
  });

  it("reports two writes that match one entry rather than letting the entry cover both", () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "settled-marker-same-stmt-"));
    const body = "await tx.orders.updateMany({ where: { id: orderId }, data: { refundSettledMinor: 0 } });";
    fs.writeFileSync(
      path.join(tree, "writer.ts"),
      [
        "export const twice = async (tx: any, orderId: string) => {",
        `  ${body}`,
        `  ${body}`,
        "};",
      ].join("\n")
    );
    const first = scan({ rootDir: tree, roots: ["."], allow: [] });
    expect(first.findings).toHaveLength(2);
    const covered = scan({ rootDir: tree, roots: ["."], allow: [entryFor(first.findings[0])] });
    expect(covered.problems).toHaveLength(1);
    expect(covered.problems[0]).toContain("match one entry");
    expect(report(covered, { strict: true })).toBe(1);
  });
});

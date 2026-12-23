// The write-conflict rule is proved by fixtures, not by the tree it reads.
//
// Each tree under fixtures/write-conflict-one-way is a shape the check has to get right:
// either it must report a second classification of a conflict, or it must say why the shape is
// not one. The caught trees are deliberately the arms the consolidation removed from
// payment.ts, one per arm, so the rule is held to the defect it exists for.
//
// The not-caught trees are the half that keeps the rule usable: constructing a conflict, a
// comment about one, and the two neighbouring facts that are not conflicts - a dead connection
// and an uncommitted abort - must all produce nothing, or the next person to write a connection
// predicate would find the guard in their way and weaken it.
import fs from "fs";
import os from "os";
import path from "path";

const { scan, report, SHARED } = require("../../scripts/check-write-conflict-one-way");

const FIXTURES = path.join(__dirname, "fixtures/write-conflict-one-way");

function materialise(name: string): string {
  const from = path.join(FIXTURES, name);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `write-conflict-${name}-`));
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name.endsWith(".txt") ? entry.name.slice(0, -4) : entry.name);
    fs.copyFileSync(source, target);
  }
  return to;
}

const run = (name: string) => scan({ rootDir: materialise(name), roots: ["."] });

describe("the write-conflict check", () => {
  it("is scoped to the module that owns the arms", () => {
    expect(SHARED).toBe("packages/utils/error-classification.ts");
  });

  it("reports an arm in the module that only re-exports them", () => {
    // The old home is not exempt, and not exempted by name either: write-conflict.ts re-exports
    // the four names and holds no rule of its own, so an arm written there is a second copy and
    // this guard has to say so. An exemption entry would stay true for exactly as long as
    // nobody added logic to that file.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "write-conflict-reexport-"));
    const dir = path.join(root, "packages", "utils");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "write-conflict.ts"),
      'export const isWriteConflict = (error: any): boolean => error?.code === "P2034";\n',
    );

    const result = scan({ rootDir: root, roots: ["."] });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].file).toBe(path.join("packages", "utils", "write-conflict.ts"));
    expect(result.findings[0].rule).toBe("WC1");
  });

  it("reports a comparison against a conflict code", () => {
    const result = run("caught-local-predicate");
    expect(result.findings).toHaveLength(2);
    for (const finding of result.findings) expect(finding.rule).toBe("WC1");
    expect(result.findings.map((finding: any) => finding.how)).toEqual([
      "compares against P2034",
      "compares against 112",
    ]);
  });

  it("reports a test for the transient label", () => {
    const result = run("caught-label");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].rule).toBe("WC3");
  });

  it("reports a regex over a conflict message", () => {
    const result = run("caught-regex");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].rule).toBe("WC4");
  });

  it("reports a comparison against the driver's own name", () => {
    const result = run("caught-codename");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].rule).toBe("WC2");
  });

  it("does not report constructing a conflict for the retry above it", () => {
    expect(run("not-caught-construction").findings).toEqual([]);
  });

  it("does not report a comment", () => {
    expect(run("not-caught-comment").findings).toEqual([]);
  });

  it("does not report a connection failure or an uncommitted abort", () => {
    expect(run("not-caught-other-facts").findings).toEqual([]);
  });

  it("fails a strict run on a finding and passes a clean one", () => {
    expect(report(run("caught-label"), { strict: true })).toBe(1);
    expect(report(run("not-caught-construction"), { strict: true })).toBe(0);
  });
});

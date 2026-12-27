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
  return { file: finding.file, fn: finding.fn, stmt: finding.stmt, reason: REASON, ...extra };
}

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

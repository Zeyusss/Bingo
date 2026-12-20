// The register is only worth something if a hole in it fails the build, so every
// case here is a hole: a script nobody registered, an entry whose script is gone,
// a guard whose step is missing or runs something else, a manual gate with no
// reason or no document, a workflow that runs a script the register never heard
// of, and the checker itself unwired.
//
// The last case is the one that matters most and is the easiest to lose: if
// scripts/check-guard-manifest.js stops being a wired guard, the register has
// stopped being read and every other case in this file becomes decoration. So the
// repo's own tree is read here, not only fixtures.
import fs from "fs";
import os from "os";
import path from "path";

const { audit } = require("../../scripts/check-guard-manifest");

const ROOT = path.join(__dirname, "../..");

const step = (name: string, run: string) => `      - name: ${name}\n        run: ${run}\n`;

function tree({
  scripts,
  lib = [],
  manifest,
  steps,
  docs = {},
}: {
  scripts: string[];
  lib?: string[];
  manifest: any;
  steps: string;
  docs?: Record<string, string>;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-manifest-"));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
  for (const name of scripts) fs.writeFileSync(path.join(dir, "scripts", name), "// planted\n");
  if (lib.length) {
    fs.mkdirSync(path.join(dir, "scripts/lib"), { recursive: true });
    for (const name of lib) fs.writeFileSync(path.join(dir, "scripts/lib", name), "// planted\n");
  }
  fs.writeFileSync(path.join(dir, ".github/workflows/ci.yml"), `jobs:\n  unit:\n    steps:\n${steps}`);
  for (const [name, text] of Object.entries(docs)) fs.writeFileSync(path.join(dir, name), text);
  return audit({ rootDir: dir, manifest });
}

const codes = (result: any) => result.findings.map((finding: any) => finding.code);

const SELF = "check-guard-manifest.js";
const SELF_STEP = "Every check script is wired or declared";
const COVERS = "Every write in every service's source whose result count is never read.";
const NOT_COVERED = "Raw commands, which the reader does not follow, and writes that record no state.";
const wired = { kind: "guard", step: "Guarded writes read their count", covers: COVERS, doesNotCover: NOT_COVERED };
const base = () => ({
  "count-guard-check.js": wired,
  [SELF]: { kind: "guard", step: SELF_STEP, covers: COVERS, doesNotCover: NOT_COVERED },
});
const baseSteps = step("Guarded writes read their count", "node scripts/count-guard-check.js") + step(SELF_STEP, "node scripts/check-guard-manifest.js");

// A tree with a real guard-manifest.json, so the pinned-check register is read from the file the
// way the repo's own run reads it.
function pinnedTree({ pinnedChecks, e2e }: { pinnedChecks: any; e2e: Record<string, string> }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-manifest-pin-"));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests/e2e"), { recursive: true });
  for (const name of ["count-guard-check.js", SELF]) fs.writeFileSync(path.join(dir, "scripts", name), "// planted\n");
  fs.writeFileSync(path.join(dir, ".github/workflows/ci.yml"), `jobs:\n  unit:\n    steps:\n${baseSteps}`);
  fs.writeFileSync(path.join(dir, "scripts/guard-manifest.json"), JSON.stringify({ scripts: base(), pinnedChecks }));
  for (const [name, text] of Object.entries(e2e)) fs.writeFileSync(path.join(dir, "tests/e2e", name), text);
  return audit({ rootDir: dir });
}

const PIN_ROW = "the register row for the claim-stage coupon cap";
const PIN_NAME = "coupon claims: the claim-stage cap admits every claim that lands together";
const PIN_FILE = "coupon-claim-races.mjs";
const pinBody = `await check("${PIN_NAME}", async () => { expect(true, "x"); }, { pinned: "${PIN_ROW}" });`;
const pinEntry = {
  [PIN_NAME]: {
    file: `tests/e2e/${PIN_FILE}`,
    rowAsWritten: PIN_ROW,
    why: "The cap is read-then-write, so claims that land together are all admitted; the check pins that so guarding the cap flips it.",
  },
};

describe("the pinned-check register", () => {
  it("accepts a pin that is registered, with its file, its row and a reason", () => {
    const result = pinnedTree({ pinnedChecks: pinEntry, e2e: { [PIN_FILE]: pinBody } });
    expect(result.findings).toEqual([]);
    expect(result.pinned).toBe(1);
  });

  it("fails a pin nobody registered, which is the whole point of the register", () => {
    const result = pinnedTree({ pinnedChecks: {}, e2e: { [PIN_FILE]: pinBody } });
    expect(codes(result)).toContain("UNREGISTERED_PIN");
  });

  it("fails an entry whose check has been renamed or deleted", () => {
    const result = pinnedTree({ pinnedChecks: pinEntry, e2e: { [PIN_FILE]: "// the check moved\n" } });
    expect(codes(result)).toContain("MISSING_CHECK");
  });

  it("fails an entry whose row text no longer matches the call", () => {
    const moved = { ...pinEntry, [PIN_NAME]: { ...pinEntry[PIN_NAME], rowAsWritten: "a row that is not in the call" } };
    const result = pinnedTree({ pinnedChecks: moved, e2e: { [PIN_FILE]: pinBody } });
    expect(codes(result)).toContain("ROW_TEXT_MISMATCH");
  });

  it("fails an entry with no file, and one with no reason", () => {
    const noFile = { ...pinEntry, [PIN_NAME]: { ...pinEntry[PIN_NAME], file: undefined } };
    expect(codes(pinnedTree({ pinnedChecks: noFile, e2e: { [PIN_FILE]: pinBody } }))).toContain("PIN_WITHOUT_FILE");
    const noWhy = { ...pinEntry, [PIN_NAME]: { ...pinEntry[PIN_NAME], why: "" } };
    expect(codes(pinnedTree({ pinnedChecks: noWhy, e2e: { [PIN_FILE]: pinBody } }))).toContain("MISSING_REASON");
  });

  it("holds this repository to exactly one pin, so a second one costs an edit here", () => {
    // toBe, not toBeGreaterThanOrEqual: a count that can rise without a test changing is a printed
    // number, not a deliberate one. Adding a pin means editing this line, which a reviewer sees.
    const result = audit({ rootDir: ROOT });
    expect(result.pinned).toBe(1);
  });
});

describe("the script register", () => {
  it("has no findings on this repository", () => {
    const result = audit({ rootDir: ROOT });
    expect(result.findings).toEqual([]);
    expect(result.guards).toBeGreaterThanOrEqual(9);
    expect(result.scripts).toBeGreaterThanOrEqual(20);
  });

  it("fails on a script nobody registered", () => {
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-new-thing.js"], manifest: base(), steps: baseSteps });
    expect(codes(result)).toEqual(["UNLISTED"]);
    expect(result.findings[0].script).toBe("check-new-thing.js");
  });

  it("fails on an entry whose script is gone", () => {
    const manifest = { ...base(), "check-deleted.js": { kind: "tool", why: "a tool that no longer exists on disk" } };
    const result = tree({ scripts: ["count-guard-check.js", SELF], manifest, steps: baseSteps });
    expect(codes(result)).toEqual(["DEAD_ENTRY"]);
  });

  it("fails when a guard's step is not in ci.yml", () => {
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps: baseSteps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD"]);
    expect(result.findings[0].detail).toContain("Every route carries its guard");
  });

  it("fails when the step exists but runs something else", () => {
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    const steps = baseSteps + step("Every route carries its guard", "node -e \"true\"");
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD"]);
    expect(result.findings[0].detail).toContain("does not run scripts/check-route-guards.js");
  });

  it("fails when an inline gate names a job that is not in ci.yml", () => {
    const manifest = { ...base(), "typecheck.js": { kind: "guard", job: "typecheck", step: "Type-check the services", covers: COVERS, doesNotCover: NOT_COVERED } };
    const result = tree({ scripts: ["count-guard-check.js", SELF, "typecheck.js"], manifest, steps: baseSteps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD", "UNWIRED_GUARD"]);
    expect(result.findings.map((finding: any) => finding.detail).join(" | ")).toContain('no ci.yml job is named "typecheck"');
  });

  it("fails when a manual gate has no reason a reviewer can argue with", () => {
    const manifest = { ...base(), "check-open-cases-per-order.mjs": { kind: "manual", documented: "DEPLOY.md", why: "manual" } };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest,
      steps: baseSteps,
      docs: { "DEPLOY.md": "node scripts/check-open-cases-per-order.mjs" },
    });
    expect(codes(result)).toEqual(["MISSING_REASON"]);
  });

  it("fails when the document that says when to run a manual gate never names it", () => {
    const manifest = {
      ...base(),
      "check-open-cases-per-order.mjs": { kind: "manual", documented: "DEPLOY.md", why: "A pre-deploy gate that needs a live database, so it cannot run in CI." },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest,
      steps: baseSteps,
      docs: { "DEPLOY.md": "run the open-case check before building the index" },
    });
    expect(codes(result)).toEqual(["UNDOCUMENTED_MANUAL"]);
  });

  it("fails when a tool is declared with no reason", () => {
    const manifest = { ...base(), "backfill-sale-price.js": { kind: "tool", why: "" } };
    const result = tree({ scripts: ["count-guard-check.js", SELF, "backfill-sale-price.js"], manifest, steps: baseSteps });
    expect(codes(result)).toEqual(["MISSING_REASON"]);
  });

  it("fails on a kind it does not know", () => {
    const manifest = { ...base(), "error-census.js": { kind: "sometimes", why: "a kind that is not in the set" } };
    const result = tree({ scripts: ["count-guard-check.js", SELF, "error-census.js"], manifest, steps: baseSteps });
    expect(codes(result)).toEqual(["UNKNOWN_KIND"]);
  });

  it("fails when ci.yml runs a script that is not on disk", () => {
    const steps = baseSteps + step("Something new", "node scripts/check-new-thing.js");
    const result = tree({ scripts: ["count-guard-check.js", SELF], manifest: base(), steps });
    expect(codes(result)).toEqual(["BROKEN_STEP"]);
  });

  it("fails when ci.yml runs a script the register does not mention", () => {
    const steps = baseSteps + step("Something new", "node scripts/check-new-thing.js");
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-new-thing.js"],
      manifest: base(),
      steps,
    });
    expect(codes(result)).toEqual(["UNLISTED", "UNLISTED_RUN"]);
  });

  it("fails when a guard does not say what it does not cover", () => {
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS } };
    const steps = baseSteps + step("Every route carries its guard", "node scripts/check-route-guards.js");
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
    expect(codes(result)).toEqual(["MISSING_SCOPE"]);
    expect(result.findings[0].detail).toBe("a guard says what it does not cover");
  });

  it("fails when the checker itself is not a wired guard", () => {
    const manifest = { "count-guard-check.js": wired };
    const result = tree({ scripts: ["count-guard-check.js", SELF], manifest, steps: baseSteps });
    expect(codes(result)).toContain("SELF_UNWIRED");
  });

  it("names the boundary of the class guard's vocabulary in its entry", () => {
    // The entry is the only place a reader learns what the guard does not prove. Its vocabulary is
    // read from string literals under apps/ and packages/, so a class that lives only in a style
    // file or a CSS-in-JS block outside those roots is invisible, and that boundary belongs in the
    // entry rather than in someone's memory.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(ROOT, "scripts/guard-manifest.json"), "utf8"),
    );
    expect(manifest.scripts["check-class-contains.js"].doesNotCover).toMatch(/style file|CSS-in-JS/);
  });
});

// The walk's reach, which is the half of this register that cannot be seen by reading the manifest:
// a green run of a register that names 83 of 97 scripts proves it looked at something, never that it
// looked at the right something. These two cases are the denominator.
describe("the walk's reach", () => {
  it("sees a .ts script and a file under lib/, and reds on both when neither is declared", () => {
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "order-events-replay.ts"],
      lib: ["strip-comments.js"],
      manifest: base(),
      steps: baseSteps,
    });
    expect(result.findings.map((finding: any) => finding.script)).toEqual([
      "lib/strip-comments.js",
      "order-events-replay.ts",
    ]);
    expect(codes(result)).toEqual(["UNLISTED", "UNLISTED"]);
  });

  it("resolves a ci.yml step by the path the manifest uses, so a lib/ script it runs is not called missing", () => {
    // A step that runs a helper under scripts/lib/ was keyed by basename, so the register was
    // asked for `db-name.mjs`, found nothing, and reported BROKEN_STEP "runs a script that is not
    // in scripts/" about a file that is there. Nothing runs a lib/ script from ci.yml today, which
    // is why this has to be pinned now rather than when somebody wires one.
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "order-events-replay.ts"],
      lib: ["db-name.mjs"],
      manifest: {
        ...base(),
        "order-events-replay.ts": { kind: "tool", why: "A read-only replay check a person runs against one database." },
        "lib/db-name.mjs": { kind: "library", why: "The database name a run resolves, imported by the scripts that need one." },
      },
      steps: baseSteps + step("unit", "node scripts/lib/db-name.mjs"),
    });
    // The entry resolves, so the finding is about the kind and not about a missing file: a wired
    // library is a real inconsistency, and saying so is the register working.
    expect(codes(result)).toEqual(["UNLISTED_RUN"]);
    expect(result.findings[0].detail).toContain("calls it a library");
  });

  it("is clean once both are declared, and a lib/ entry is keyed by its path", () => {
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "order-events-replay.ts"],
      lib: ["strip-comments.js"],
      manifest: {
        ...base(),
        "order-events-replay.ts": { kind: "tool", why: "A read-only replay check a person runs against one database." },
        "lib/strip-comments.js": { kind: "library", why: "Source with comments blanked, imported by two checkers." },
      },
      steps: baseSteps,
    });
    expect(result.findings).toEqual([]);
  });
});

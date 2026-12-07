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
  manifest,
  steps,
  docs = {},
}: {
  scripts: string[];
  manifest: any;
  steps: string;
  docs?: Record<string, string>;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-manifest-"));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".github/workflows"), { recursive: true });
  for (const name of scripts) fs.writeFileSync(path.join(dir, "scripts", name), "// planted\n");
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
});

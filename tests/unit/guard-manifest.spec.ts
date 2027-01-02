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
import { spawnSync } from "child_process";

const { audit } = require("../../scripts/check-guard-manifest");

const ROOT = path.join(__dirname, "../..");

const step = (name: string, run: string) => `      - name: ${name}\n        run: ${run}\n`;

// Every fixture workflow is built with the shape the visibility arm holds this repository to: a
// `Unit suite` step to anchor on, an id on every step from there down, and a `Which steps ran` line
// that names them in order. Fixtures are workflows too, and a fixture without that shape would be
// testing a workflow this repository does not have - so the builder plants the shape rather than the
// arm exempting the fixture, which is the weaker form and would let a real missing step pass.
let planted = 0;
const withVisibility = (steps: string): string => {
  const anchored = /^ {6}- name: Unit suite$/m.test(steps) ? steps : `${step("Unit suite", "npm run test:unit")}${steps}`;
  const named: { id: string; name: string }[] = [];
  const withIds = anchored.replace(/^ {6}- name: (.+)$/gm, (line: string, name: string) => {
    const id = `s${(planted += 1)}`;
    named.push({ id, name });
    return `${line}\n        id: ${id}`;
  });
  const report = named
    .map(({ id, name }) => `            report "${name}" "\${{ steps.${id}.outcome }}"`)
    .join("\n");
  return `${withIds}      - name: Which steps ran\n        if: always()\n        run: |\n${report}\n`;
};

function tree({
  scripts,
  lib = [],
  manifest,
  steps,
  // A workflow with more than one job. `steps` writes the single-job tree every other case uses;
  // this one exists for the cases about a step being in the job an entry names, which a one-job
  // fixture cannot ask.
  jobs,
  workflows = {},
  docs = {},
}: {
  scripts: string[];
  lib?: string[];
  manifest: any;
  steps: string;
  jobs?: Record<string, string>;
  // Workflows other than ci.yml, which a `smoke` entry names and the checker reads.
  workflows?: Record<string, string>;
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
  const ciText = jobs
    ? `jobs:\n${Object.entries(jobs)
        .map(([name, body]) => `  ${name}:\n    steps:\n${name === "unit" ? withVisibility(body) : body}`)
        .join("")}`
    : `jobs:\n  unit:\n    steps:\n${withVisibility(steps)}`;
  fs.writeFileSync(path.join(dir, ".github/workflows/ci.yml"), ciText);
  for (const [name, text] of Object.entries(workflows)) {
    fs.writeFileSync(path.join(dir, ".github/workflows", name), `jobs:\n  flows:\n    steps:\n${text}`);
  }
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
  fs.writeFileSync(path.join(dir, ".github/workflows/ci.yml"), `jobs:\n  unit:\n    steps:\n${withVisibility(baseSteps)}`);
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

  it("fails when the step only echoes the script's name", () => {
    // The hole the register carried for two days. The wiring test was a substring of the step's
    // body, so a step that PRINTED the script's path satisfied it while nothing ran. Measured on the
    // real tree before this fix: replacing the self-check's own `run:` line with this echo left the
    // audit at 0 findings, which is the shape this lane refuses everywhere else - a check that is
    // wired in name and not in fact - except here the instrument could not tell the difference.
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    const steps = baseSteps + step("Every route carries its guard", 'echo "run scripts/check-route-guards.js"');
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD"]);
    expect(result.findings[0].detail).toContain("does not run scripts/check-route-guards.js");
  });

  it("fails when the step names the script only in a comment", () => {
    // The same hole through the other door: a `#` comment inside the step body is part of the body
    // text and was part of the substring, so a step that ran nothing could carry the name.
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    const steps = baseSteps + step("Every route carries its guard", "echo hi  # scripts/check-route-guards.js");
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD"]);
  });

  it("accepts a command that carries an environment assignment before it", () => {
    // The deploy-env step runs `COOKIE_SAME_SITE=lax REFRESH_TOKEN_SECRET=ci-placeholder node
    // scripts/check-deploy-env.js`, and a rule that took the first token as the command red a guard
    // that genuinely runs. Over-strict is the failure mode this register exists to avoid: a guard
    // that reds on a wired step teaches people to skip the check, which is worse than no check.
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    const steps = baseSteps + step("Every route carries its guard", "COOKIE_SAME_SITE=lax node scripts/check-route-guards.js");
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
    expect(codes(result)).toEqual([]);
  });

  it("accepts a step that runs the script with a leading ./ on the path", () => {
    // `./scripts/x.js` and `scripts/x.js` are the same guard. The check reads the command, so the
    // spelling of the path must not decide whether the step counts as wired.
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    const steps = baseSteps + step("Every route carries its guard", "node ./scripts/check-route-guards.js");
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
    expect(codes(result)).toEqual([]);
  });

  it("reds a step that reaches the script through a runner named by absolute path", () => {
    // Disclosed rather than silently passed: `/usr/local/bin/node` is not one of the runner tokens,
    // so the step is reported as not running the guard. The fix is to write `node scripts/x.js`.
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    const steps = baseSteps + step("Every route carries its guard", "/usr/local/bin/node scripts/check-route-guards.js");
    const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD"]);
  });

  it("reds a step that reaches the script behind a prefix command", () => {
    // `env`, `sudo` and `time` put a wrapper where the runner would be. Also disclosed rather than
    // guessed at, for the same reason as the absolute-path runner above.
    const manifest = { ...base(), "check-route-guards.js": { kind: "guard", step: "Every route carries its guard", covers: COVERS, doesNotCover: NOT_COVERED } };
    for (const prefix of ["env", "sudo", "time"]) {
      const steps = baseSteps + step("Every route carries its guard", `${prefix} node scripts/check-route-guards.js`);
      const result = tree({ scripts: ["count-guard-check.js", SELF, "check-route-guards.js"], manifest, steps });
      expect([prefix, codes(result)]).toEqual([prefix, ["UNWIRED_GUARD"]]);
    }
  });

  it("fails when an inline gate names a job that is not in ci.yml", () => {
    const manifest = { ...base(), "typecheck.js": { kind: "guard", job: "typecheck", step: "Type-check the services", covers: COVERS, doesNotCover: NOT_COVERED } };
    const result = tree({ scripts: ["count-guard-check.js", SELF, "typecheck.js"], manifest, steps: baseSteps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD", "UNWIRED_GUARD"]);
    expect(result.findings.map((finding: any) => finding.detail).join(" | ")).toContain('no ci.yml job is named "typecheck"');
  });

  it("fails when a gate names a job and a step that runs something else", () => {
    // The shape that went unchecked for a year. The job branch verified the job existed and that a
    // step carried that name, and the body test that holds an entry to its script sat in the other
    // branch - so an entry naming a job and a step that runs a different script passed the gate
    // that exists to hold the two together. This case is red on the old checker, which is why it is
    // the case that shows the hole; what was green on the old checker is the SHAPE - no finding at
    // all for an entry naming a job and a step that runs something else.
    const manifest = {
      ...base(),
      "typecheck.js": { kind: "guard", job: "unit", step: "Guarded writes read their count", covers: COVERS, doesNotCover: NOT_COVERED },
    };
    const result = tree({ scripts: ["count-guard-check.js", SELF, "typecheck.js"], manifest, steps: baseSteps });
    expect(codes(result)).toEqual(["UNWIRED_GUARD"]);
    expect(result.findings[0].detail).toContain("does not run scripts/typecheck.js");
  });

  it("fails when a gate names a job and a step that lives in a different job", () => {
    // The half #2714 did not reach. The body test now runs, and it ran against a list of every step
    // in the workflow: the entry below names the `typecheck` job and a step that lives in `unit`,
    // and the old checker found that step and passed it, because a flat list cannot tell which job
    // a step belongs to. What this asserts is a refusal, so it is red on the old checker - the same
    // direction as the case above, and the only honest one for a hole in a gate.
    const manifest = {
      ...base(),
      "typecheck.js": { kind: "guard", job: "typecheck", step: "Guarded writes read their count", covers: COVERS, doesNotCover: NOT_COVERED },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "typecheck.js"],
      manifest,
      steps: "",
      jobs: {
        unit: baseSteps,
        typecheck: step("Type-check the services", "node scripts/typecheck.js"),
      },
    });
    expect(codes(result)).toEqual(["UNWIRED_GUARD"]);
    // Not "not found": the step was found, in another job, and the message has to say so or it is
    // the same wrong sentence one level out.
    expect(result.findings[0].detail).toContain('the job "typecheck" names no ci.yml step "Guarded writes read their count"');
    expect(result.findings[0].detail).toContain('that step lives in job "unit"');
  });

  it("refuses to choose when two jobs anchor to the unit suite, instead of reading the first one", () => {
    // The money lane's decoy: a job ahead of the real one carrying both a `Unit suite` step and a
    // matching `Which steps ran` line. Taking the first job in document order printed ok while the
    // real job was never read, so the check answered about a job it had chosen rather than the one the
    // workflow has. Two anchors is a fact this check cannot resolve, and it says so.
    const decoy = `${step("Unit suite", "npm run test:unit")}      - name: Which steps ran\n        if: always()\n        run: |\n            report "Unit suite" "\${{ steps.s1.outcome }}"\n`;
    const result = tree({
      scripts: ["count-guard-check.js", SELF],
      manifest: base(),
      steps: "",
      jobs: { other: decoy, unit: baseSteps },
    });
    expect(codes(result)).toContain("AMBIGUOUS_UNIT_JOB");
    const finding = result.findings.find((f: any) => f.code === "AMBIGUOUS_UNIT_JOB");
    expect(finding.detail).toContain("2 jobs carry");
    expect(finding.detail).toContain('"other"');
    expect(finding.detail).toContain('"unit"');
  });

  it("still reads the one job that anchors, so the refusal above is about the second job", () => {
    // The positive control: without it a checker that refused every workflow with more than one job
    // would pass the case above, and every real workflow would be refused with it.
    const result = tree({
      scripts: ["count-guard-check.js", SELF],
      manifest: base(),
      steps: "",
      jobs: { unit: baseSteps, typecheck: step("Type-check the services", "node scripts/typecheck.js") },
    });
    expect(codes(result)).not.toContain("AMBIGUOUS_UNIT_JOB");
  });

  it("accepts a gate whose step is in the job it names, so the refusal above is about the job", () => {
    // The positive control. Without it a checker that refused every entry naming a job would pass
    // the case above, and every inline gate in the manifest would be refused with it.
    const manifest = {
      ...base(),
      "typecheck.js": { kind: "guard", job: "typecheck", step: "Type-check the services", covers: COVERS, doesNotCover: NOT_COVERED },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "typecheck.js"],
      manifest,
      steps: "",
      jobs: {
        unit: baseSteps,
        typecheck: step("Type-check the services", "node scripts/typecheck.js"),
      },
    });
    expect(result.findings).toEqual([]);
  });

  it("fails when a step document shows the command outside its numbered steps", () => {
    // The half UNDOCUMENTED_INVOCATION could not hold. A document that numbers its steps is a
    // checklist a person follows in order, and a command in an aside is a sentence about the script
    // rather than a step that runs it - measured on DEPLOY.md, where moving the preview's invocation
    // into the introduction left the old checker saying "ok". This asserts a refusal, so it is red
    // on the old checker and green on this one.
    const manifest = {
      ...base(),
      "preview-coupon-redemption-collapse.ts": {
        kind: "manual",
        documentedAs: "step",
        documented: "DEPLOY.md",
        why: "Read-only preview of what a boot would collapse, against a database that matters.",
      },
    };
    const doc = [
      "# Deploy checklist",
      "",
      "## Upgrading an existing deployment",
      "",
      "A note kept here for reference: `npx ts-node scripts/preview-coupon-redemption-collapse.ts` was useful once.",
      "",
      "## 2. Database",
      "",
      "1. Push the schema.",
      "2. Start the service and read what it logs.",
      "",
    ].join("\n");
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "preview-coupon-redemption-collapse.ts"],
      manifest,
      steps: baseSteps,
      docs: { "DEPLOY.md": doc },
    });
    expect(codes(result)).toEqual(["UNDOCUMENTED_STEP"]);
    expect(result.findings[0].detail).toContain("outside every numbered step");
  });

  it("refuses a documentedAs value it does not know, rather than falling back to the weaker rule", () => {
    // A typo must not buy less coverage. "stepz" is the shape a hand-written manifest actually
    // produces, and if it fell through to the line rule the entry would silently be held to the
    // check this cut exists to strengthen - a comment pretending to be a rule.
    const manifest = {
      ...base(),
      "preview-coupon-redemption-collapse.ts": {
        kind: "manual",
        documentedAs: "stepz",
        documented: "DEPLOY.md",
        why: "Read-only preview of what a boot would collapse, against a database that matters.",
      },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "preview-coupon-redemption-collapse.ts"],
      manifest,
      steps: baseSteps,
      docs: { "DEPLOY.md": "# Deploy checklist\n\n8. Run `npx ts-node scripts/preview-coupon-redemption-collapse.ts`.\n" },
    });
    expect(codes(result)).toEqual(["UNKNOWN_DOCUMENTED_AS"]);
    expect(result.findings[0].detail).toContain('documentedAs "stepz" is not "step"');
  });

  it("accepts a step document whose command is inside a numbered step, and a reference that is not one", () => {
    // Two arms, because the rule has two: the declaration decides, not the document's shape. The
    // same prose document is refused as a step and accepted as a reference - which is the point,
    // since docs/WORKFLOW.md states its moment in prose and has no steps to sit in.
    const entry = (documentedAs?: string) => ({
      kind: "manual",
      ...(documentedAs ? { documentedAs } : {}),
      documented: "DEPLOY.md",
      why: "Read-only preview of what a boot would collapse, against a database that matters.",
    });
    const inStep = ["# Deploy checklist", "", "## 2. Database", "", "8. Before a deploy, run `npx ts-node scripts/preview-coupon-redemption-collapse.ts`.", ""].join("\n");
    const prose = ["# Deploy checklist", "", "## Notes", "", "Run `npx ts-node scripts/preview-coupon-redemption-collapse.ts` when curious.", ""].join("\n");
    const audit = (documentedAs: string | undefined, doc: string) =>
      tree({
        scripts: ["count-guard-check.js", SELF, "preview-coupon-redemption-collapse.ts"],
        manifest: { ...base(), "preview-coupon-redemption-collapse.ts": entry(documentedAs) },
        steps: baseSteps,
        docs: { "DEPLOY.md": doc },
      });
    expect(codes(audit("step", inStep))).toEqual([]);
    expect(codes(audit(undefined, prose))).toEqual([]);
    // And the same prose document, declared a step, is the finding above rather than a pass.
    expect(codes(audit("step", prose))).toEqual(["UNDOCUMENTED_STEP"]);
  });

  it("holds every manual script DEPLOY.md documents to a numbered step, because that document is a checklist", () => {
    // The claim is about this repository's own document, so the real manifest and the real DEPLOY.md
    // are read rather than a fixture. DEPLOY.md numbers its sections and its steps, so the stronger
    // rule is available to every script it documents - and four of them did not declare it, which is
    // what this case catches: with no declaration the weaker line rule accepts a command in an aside,
    // and a reader following the checklist meets a sentence instead of a step.
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/guard-manifest.json"), "utf8"));
    const documented = Object.entries<any>(manifest.scripts).filter(
      ([, entry]) => entry.kind === "manual" && entry.documented === "DEPLOY.md",
    );
    expect(documented.length).toBeGreaterThan(0);
    expect(documented.filter(([, entry]) => entry.documentedAs !== "step").map(([name]) => name)).toEqual([]);

    // And the declaration is true of the document as it stands rather than a claim about intent: move
    // one of those commands out of its numbered step, keeping the name in prose, and the gate names it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-manifest-deploy-"));
    for (const name of fs.readdirSync(ROOT)) {
      if (name === "DEPLOY.md" || name === "node_modules" || name === ".git") continue;
      fs.symlinkSync(path.join(ROOT, name), path.join(dir, name));
    }
    const deploy = fs.readFileSync(path.join(ROOT, "DEPLOY.md"), "utf8");
    const command = /^.*node scripts\/check-objectid-columns\.mjs.*\n/m;
    expect(deploy).toMatch(command);
    const moved =
      deploy.replace(command, "") +
      "\n## Notes\n\nFor reference, `node scripts/check-objectid-columns.mjs` names each column and the rows in it.\n";
    fs.writeFileSync(path.join(dir, "DEPLOY.md"), moved);

    const result = audit({ rootDir: dir, manifest: manifest.scripts });
    const named = result.findings.filter((finding: any) => finding.script === "check-objectid-columns.mjs");
    expect(named.map((finding: any) => finding.code)).toEqual(["UNDOCUMENTED_STEP"]);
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

  it("names the kind that fits when a file under scripts/lib is unlisted", () => {
    // The message is the whole of what a reader gets, and for a lib file two of the kinds it used to
    // offer do not apply. `manual` is the one that looked like "declare why not", and it is what put a
    // module with a CLI into the register as a step DEPLOY.md does not have.
    const result = tree({
      scripts: ["count-guard-check.js", SELF],
      lib: ["unlisted-library.js"],
      manifest: base(),
      steps: baseSteps,
    });
    expect(codes(result)).toEqual(["UNLISTED"]);
    // The phrase the lib path adds, and the absence of the one it replaces: asserting only "library"
    // and "smoke" would pass on the generic message too, which is how a case proves nothing.
    expect(result.findings[0].detail).toContain("a file under scripts/lib is code other scripts use");
    expect(result.findings[0].detail).not.toContain("wire it into ci.yml as a guard");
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

  it("fails when an e2e workflow runs a gate the register calls manual", () => {
    // The hole this closed: two entries sat as manual while e2e.yml and ui-e2e.yml ran them before
    // every spec. `manual` means no machine runs this, and nothing compared that claim with the
    // workflows, so a reader was sent to DEPLOY.md for a gate that had already run twice.
    const manifest = {
      ...base(),
      "check-open-cases-per-order.mjs": { kind: "manual", documented: "DEPLOY.md", why: "A pre-deploy gate that needs a live database, so it cannot run in CI." },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest,
      steps: baseSteps,
      workflows: { "e2e.yml": step("Run the open-case check", "node scripts/check-open-cases-per-order.mjs") },
      docs: { "DEPLOY.md": "node scripts/check-open-cases-per-order.mjs" },
    });
    expect(codes(result)).toEqual(["MANUAL_BUT_RUN"]);
    expect(result.findings[0].detail).toContain("e2e.yml");
  });

  it("leaves the ci.yml cell to the finding that gives the right advice, rather than speaking twice", () => {
    // One cell is shared by both findings: a manual entry ci.yml runs. The fix there is `guard`, which
    // is what UNLISTED_RUN says; MANUAL_BUT_RUN would say `smoke`. Two findings and two instructions
    // for one script, one of them wrong, and nothing red to say which - so the manual scan skips
    // ci.yml and this cell has exactly one verdict.
    const manifest = {
      ...base(),
      "check-open-cases-per-order.mjs": { kind: "manual", documented: "DEPLOY.md", why: "A pre-deploy gate that needs a live database, so it cannot run in CI." },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest,
      steps: baseSteps + step("Run the open-case check", "node scripts/check-open-cases-per-order.mjs"),
      docs: { "DEPLOY.md": "node scripts/check-open-cases-per-order.mjs" },
    });
    expect(codes(result)).toEqual(["UNLISTED_RUN"]);
  });

  it("fails when the document names a manual script but never shows the command", () => {
    // The name is not the moment. A sentence that mentions the script while describing what it does
    // satisfied the name check and left a reader with nothing to run, which is what the gate promised
    // to prevent.
    const manifest = {
      ...base(),
      "check-open-cases-per-order.mjs": { kind: "manual", documented: "DEPLOY.md", why: "A pre-deploy gate that needs a live database, so it cannot run in CI." },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest,
      steps: baseSteps,
      docs: { "DEPLOY.md": "When it does name rows, `check-open-cases-per-order.mjs` prints them and exits 1." },
    });
    expect(codes(result)).toEqual(["UNDOCUMENTED_INVOCATION"]);
  });

  it("passes when one line carries the name and a runtime before it", () => {
    const manifest = {
      ...base(),
      "check-open-cases-per-order.mjs": { kind: "manual", documented: "DEPLOY.md", why: "A pre-deploy gate that needs a live database, so it cannot run in CI." },
    };
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest,
      steps: baseSteps,
      docs: {
        "DEPLOY.md": "When it does name rows, `check-open-cases-per-order.mjs` prints them.\n\n   Run `DATABASE_URL=... node scripts/check-open-cases-per-order.mjs` before the build.",
      },
    });
    expect(codes(result)).toEqual([]);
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

// The `smoke` kind, which exists because #2494 wired two database pre-checks into e2e.yml and
// ui-e2e.yml: `guard` reads ci.yml and only ci.yml, so it reds UNWIRED_GUARD on a script that does
// run, and `manual` says no machine runs it when one does. The kind is only worth having if its
// name is compared against the file it claims, so every case below is a smoke entry that claims
// something the tree does not do.
describe("a smoke entry, which names a workflow other than ci.yml", () => {
  const SMOKE_STEP = "The deploy's pre-checks";
  const smoke = (overrides: any = {}) => ({
    kind: "smoke",
    workflow: ["e2e.yml"],
    step: SMOKE_STEP,
    why: "A pre-deploy gate that runs in the e2e flow before any spec writes.",
    ...overrides,
  });
  const e2e = step(SMOKE_STEP, "node scripts/check-open-cases-per-order.mjs");

  it("accepts one whose step runs the script, and says nothing about it", () => {
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest: { ...base(), "check-open-cases-per-order.mjs": smoke() },
      steps: baseSteps,
      workflows: { "e2e.yml": e2e },
    });

    expect(codes(result)).toEqual([]);
  });

  it("reds when the workflow it names is not there", () => {
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest: { ...base(), "check-open-cases-per-order.mjs": smoke({ workflow: ["e2e.yml"] }) },
      steps: baseSteps,
      // Only ui-e2e.yml exists, so the entry names a file nobody wrote.
      workflows: { "ui-e2e.yml": e2e },
    });

    expect(codes(result)).toEqual(["UNWIRED_SMOKE"]);
    expect(result.findings[0].detail).toContain("no workflow file .github/workflows/e2e.yml");
  });

  it("reds when the step it names is not in that workflow", () => {
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest: { ...base(), "check-open-cases-per-order.mjs": smoke({ step: "A step nobody wrote" }) },
      steps: baseSteps,
      workflows: { "e2e.yml": e2e },
    });

    expect(codes(result)).toEqual(["UNWIRED_SMOKE"]);
    expect(result.findings[0].detail).toContain('no e2e.yml step is named "A step nobody wrote"');
  });

  it("reds when the step it names runs something else, which is the label-not-a-check case", () => {
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest: { ...base(), "check-open-cases-per-order.mjs": smoke() },
      steps: baseSteps,
      // The step exists and is named right, and runs a different script: the entry would be a
      // label rather than a check if this passed.
      workflows: { "e2e.yml": step(SMOKE_STEP, "node scripts/count-guard-check.js") },
    });

    expect(codes(result)).toEqual(["UNWIRED_SMOKE"]);
    expect(result.findings[0].detail).toContain("does not run scripts/check-open-cases-per-order.mjs");
  });

  it("reds when it names no workflow or no step at all", () => {
    const noWorkflow = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest: { ...base(), "check-open-cases-per-order.mjs": smoke({ workflow: undefined }) },
      steps: baseSteps,
      workflows: { "e2e.yml": e2e },
    });
    expect(codes(noWorkflow)).toEqual(["UNWIRED_SMOKE"]);

    const noStep = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest: { ...base(), "check-open-cases-per-order.mjs": smoke({ step: undefined }) },
      steps: baseSteps,
      workflows: { "e2e.yml": e2e },
    });
    expect(codes(noStep)).toEqual(["UNWIRED_SMOKE"]);
  });

  it("checks every workflow an entry names, not only the first", () => {
    // The two pre-checks this repo wires run in BOTH e2e flows. A kind that could only name one
    // file would leave the other unverified, which is the same defect one level down.
    const result = tree({
      scripts: ["count-guard-check.js", SELF, "check-open-cases-per-order.mjs"],
      manifest: { ...base(), "check-open-cases-per-order.mjs": smoke({ workflow: ["e2e.yml", "ui-e2e.yml"] }) },
      steps: baseSteps,
      // e2e.yml runs it; ui-e2e.yml has the step but not the command.
      workflows: { "e2e.yml": e2e, "ui-e2e.yml": step(SMOKE_STEP, "node scripts/count-guard-check.js") },
    });

    expect(codes(result)).toEqual(["UNWIRED_SMOKE"]);
    expect(result.findings[0].detail).toContain("the ui-e2e.yml step");
  });

  it("accepts the two this repo actually wires, read from the real tree", () => {
    // Not a fixture: the register's own entries against the workflows in this checkout, so a
    // rename of either step is caught here rather than by a deploy that runs nothing.
    const result = audit({ rootDir: ROOT });
    const smokeFindings = result.findings.filter(
      (finding: any) => finding.code === "UNWIRED_SMOKE"
    );
    expect(smokeFindings).toEqual([]);
  });
});

describe("the checker's own command line", () => {
  const run = (args: string[]) =>
    spawnSync(process.execPath, [path.join(ROOT, "scripts/check-guard-manifest.js"), ...args], {
      encoding: "utf8",
      cwd: ROOT,
    });

  it("refuses an option it does not implement, by name", () => {
    // The live instance: docs/gates-before-a-cut.md told readers to run this with `--strict`, the
    // script never read the flag, and `--strict --nonsense-flag` exited 0 and printed ok. The
    // document was wrong because the tool agreed with it. A refusal fails the first person who
    // types it, which is what fixes the document.
    const result = run(["--strict"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown option --strict");
    expect(result.stderr).toContain("--json");
  });

  it("still runs with the option it does implement", () => {
    const result = run(["--json"]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.scripts).toBeGreaterThan(0);
    expect(Array.isArray(parsed.findings)).toBe(true);
  });
});

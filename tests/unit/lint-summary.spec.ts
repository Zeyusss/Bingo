// The lint summary is the step's whole verdict, and nothing drove it.
//
// Row 4143. `scripts/lint-summary.mjs` is the command `ci.yml` runs at the end of the Lint step, so
// its exit code is the step's: it decides whether an ESLint error fails the build, whether warnings
// stay advisory, and whether a report too small to be the tree is refused. No case named it, which
// meant the one line that turns ESLint's JSON into a pass or a red was checked by reading it.
//
// The cases run the script as the workflow does - `node scripts/lint-summary.mjs <report>` - rather
// than importing it, because the thing under test is the process exit code the step reads. Each
// fixture is a report built here: the script refuses anything under 1160 files as a tree that
// disappeared, so the fixtures carry the floor and one case carries fewer than the floor on purpose.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.join(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/lint-summary.mjs");

/** A report of `count` files, with the messages given to the first ones. */
const report = (count: number, messages: { severity: number; ruleId: string | null }[] = []) =>
  Array.from({ length: count }, (_, index) => ({
    filePath: `/repo/apps/app/src/file-${index}.ts`,
    messages: index < messages.length ? [messages[index]] : [],
  }));

const run = (contents: unknown) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-summary-"));
  const file = path.join(dir, "eslint-report.json");
  fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  return spawnSync(process.execPath, [SCRIPT, file], { cwd: dir, encoding: "utf8" });
};

describe("the lint summary is the step's verdict", () => {
  it("fails the step on one error and says which rule it was", () => {
    const result = run(report(1200, [{ severity: 2, ruleId: "no-debugger" }]));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Errors by rule: 1");
    expect(result.stdout).toContain("no-debugger");
    expect(result.stderr).toContain("lint failed: 1 error(s)");
  });

  it("passes on warnings alone and still prints their count per rule", () => {
    // The half that would be lost if the exit code were the only thing anyone checked: warnings are
    // advisory, and the per-rule counts are what makes growth in one of them visible on a green run.
    const result = run(
      report(1200, [
        { severity: 1, ruleId: "@typescript-eslint/no-explicit-any" },
        { severity: 1, ruleId: "@typescript-eslint/no-explicit-any" },
        { severity: 1, ruleId: "no-console" },
      ]),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Warnings by rule: 3");
    expect(result.stdout).toContain("2  @typescript-eslint/no-explicit-any");
    expect(result.stdout).toContain("1  no-console");
    expect(result.stdout).toContain("Errors by rule: 0");
    expect(result.stdout).toContain("lint passed (warnings do not fail the step)");
  });

  it("refuses a report too small to be the tree", () => {
    // The failure this exists for: an ignore that swallows the source tree makes every rule pass.
    const result = run(report(12));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("only 12 files were linted");
    expect(result.stderr).toContain("at least 1160");
  });

  it("refuses a report it cannot read rather than reading it as clean", () => {
    const result = run("not json at all");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no usable report");
  });

  it("counts a message with no rule id under the name it prints for one", () => {
    // ESLint reports a parse error with `ruleId: null`, and a summary that dropped those would print
    // a smaller total than the report carries - which on an error is the direction that matters.
    const result = run(report(1200, [{ severity: 2, ruleId: null }]));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Errors by rule: 1");
    expect(result.stdout).toContain("(parse error or directive)");
  });

  it("names the file that carries the most problems", () => {
    const files = report(1200);
    files[3].messages = [
      { severity: 2, ruleId: "no-eval" },
      { severity: 1, ruleId: "no-console" },
    ];
    const result = run(files);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Files with the most problems:");
    expect(result.stdout).toContain("file-3.ts");
  });
});

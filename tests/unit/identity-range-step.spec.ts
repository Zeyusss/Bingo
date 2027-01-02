// The step between the identity gate and the attribution checker, which used to read the range out
// of the gate's log.
//
// The gate has two honest success sentences - "N commit(s) in <range> ok" and "nothing in this range
// is this run's to judge" - and the consumer's sed understood only the first. So a run that measured
// a range and found nothing in it to judge made the next step print "the identity step reported no
// range, so this measured nothing": a claim about a measurement it had not taken. The gate publishes
// `range=` and `judged=` now and this step reads them, which is three states and three answers.
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

const ROOT = path.join(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/identity-range-step.mjs");

const fixtureChecker = (exitCode: number) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-range-"));
  const file = path.join(dir, "checker.mjs");
  fs.writeFileSync(file, `console.log("checker argv: " + process.argv.slice(2).join(" "));\nprocess.exit(${exitCode});\n`);
  return { dir, file };
};

const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });

describe("the step between the identity gate and the attribution checker", () => {
  it("refuses a run whose gate published no range, without claiming a measurement was not taken", () => {
    const result = run(["--range", "", "--judged", "3"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("published no range for this run");
    // The old sentence, and the reason this cut exists: it asserted that nothing had been measured
    // when the gate had measured a range and found nothing in it to judge.
    expect(result.stderr).not.toContain("so this measured nothing");
  });

  it("says out loud when the gate judged no commit, and runs no checker", () => {
    const checker = fixtureChecker(9);
    try {
      const result = run(["--range", "a..b", "--judged", "0", "--checker", checker.file]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("judged no commit in a..b");
      // Not run: a checker invoked with a range it was not meant to see is the silent pass this
      // branch exists to prevent, and exit 9 is how the fixture would show it.
      expect(result.stdout).not.toContain("checker argv");
    } finally {
      fs.rmSync(checker.dir, { recursive: true, force: true });
    }
  });

  it("runs the checker on the range when the gate judged commits, and returns its exit code", () => {
    const checker = fixtureChecker(7);
    try {
      const result = run(["--range", "c..d", "--judged", "2", "--checker", checker.file]);
      expect(result.status).toBe(7);
      expect(result.stdout).toContain("checker argv: --range c..d");
    } finally {
      fs.rmSync(checker.dir, { recursive: true, force: true });
    }
  });
});

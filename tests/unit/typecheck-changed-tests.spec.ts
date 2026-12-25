// The step that compiles the files under tests/ a PR changes and no project owns.
//
// Three behaviours are pinned here, and each is one this step could lose quietly:
//
// - it measures the changed files under tests/ and not the harness trees, because a `.ts` under
//   `tests/ui/` is a browser script and a `.mjs` anywhere is not something tsc compiles;
// - it counts an error in a file the diff changed as this diff's, and an error elsewhere in the
//   program as somebody else's - the same split the two steps beside it make;
// - it exits non-zero when the diff changed files under tests/ and it measured none of them. That
//   is the row's own subject: a step that can silently measure nothing and print a clean line.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const {
  IS_CLAIMED,
  changedTestFiles,
  listedFiles,
  verdict,
  compilerDidNotFinish,
} = require("../../scripts/typecheck-changed-tests");

const ROOT = path.join(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/typecheck-changed-tests.js");

const run = (...args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });

describe("typecheck-changed-tests", () => {
  it("claims the files under tests/ that tsc compiles, and not the harness trees", () => {
    expect(IS_CLAIMED("tests/unit/a.spec.ts")).toBe(true);
    expect(IS_CLAIMED("tests/helpers/raw-command.ts")).toBe(true);
    // The browser and E2E harness: scripts, not programs tsc compiles.
    expect(IS_CLAIMED("tests/ui/noise.d.ts")).toBe(false);
    expect(IS_CLAIMED("tests/e2e/flows.mjs")).toBe(false);
    // Outside tests/, and not a source file even inside it.
    expect(IS_CLAIMED("apps/order-service/src/index.ts")).toBe(false);
    expect(IS_CLAIMED("tests/unit/fixture.json")).toBe(false);
  });

  it("reads the committed diff, the working tree and the untracked list, then filters", () => {
    const git = (args: string[]) => {
      if (args[0] === "diff" && args.includes("HEAD")) return ["tests/helpers/touched.ts"];
      if (args[0] === "ls-files") return ["tests/helpers/new.ts", "tests/ui/flows.mjs", "docs/readme.md"];
      return ["tests/unit/committed.spec.ts", "apps/x/src/y.ts"];
    };

    expect(changedTestFiles({ base: "origin/master", git })).toEqual([
      "tests/helpers/new.ts",
      "tests/helpers/touched.ts",
      "tests/unit/committed.spec.ts",
    ]);
  });

  it("keeps an error in a changed file and counts one elsewhere", () => {
    const { added, elsewhere } = verdict(
      ["tests/helpers/raw-command.ts"],
      [
        { file: "tests/helpers/raw-command.ts", code: "TS2322", message: "a" },
        { file: "tests/helpers/other.ts", code: "TS7006", message: "b" },
      ],
    );

    expect(added.map((entry: any) => entry.file)).toEqual(["tests/helpers/raw-command.ts"]);
    expect(elsewhere.map((entry: any) => entry.file)).toEqual(["tests/helpers/other.ts"]);
  });

  it("reads the compiler's file listing as repo-relative paths, dropping anything outside", () => {
    const listed = listedFiles(
      [
        path.join(ROOT, "tests/helpers/raw-command.ts"),
        path.join(ROOT, "node_modules/typescript/lib/lib.es5.d.ts"),
        "/somewhere/else/outside.ts",
        "not-an-absolute-line",
      ].join("\n"),
    );

    expect(listed).toEqual(["tests/helpers/raw-command.ts", "node_modules/typescript/lib/lib.es5.d.ts"]);
  });

  it("treats a killed or silent compiler as no result rather than as clean", () => {
    // 0 and 2 are the two codes a finished run uses; 134 is a heap abort and null a signal.
    expect(compilerDidNotFinish(0)).toBe(false);
    expect(compilerDidNotFinish(2)).toBe(false);
    expect(compilerDidNotFinish(134)).toBe(true);
    expect(compilerDidNotFinish(null)).toBe(true);
  });

  it("says there is nothing to measure, and exits 0, when the diff touched no file it claims", () => {
    // A harness path is named rather than a commit: this spec file is itself untracked while it runs,
    // so the working-tree read would claim it and the diff would never be empty. `--files` is the
    // honest way to say "these are the changed paths" and this one is not a file this step compiles.
    const result = run("--base", "HEAD", "--files", "tests/ui/noise.d.ts");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing to measure");
  });

  it("fails when the diff changed a file it claims and the run measured none of them", () => {
    // A path this step claims that the compiler cannot include: the temp config lists it, tsc cannot
    // find it, and `--listFiles` never names it. That is the shape the guard exists for - a diff that
    // touched files under tests/ and a run that measured nothing - so the exit has to be non-zero
    // rather than a clean line over an empty program.
    const result = run("--base", "HEAD", "--files", "tests/helpers/does-not-exist.ts");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("measured 0 of them");
  });

  it("names the debt it refuses, and says the baseline it names is not one it reads", () => {
    // The sentence #2736 needed and did not get. A file is compiled here only because the diff
    // touched it, so an error in it may be older than the branch and unchanged by it. The record the
    // specs step keeps is named so a reader is not left hunting for a baseline this step never reads
    // - and the same sentence says it is not an option here, so the next reader does not reach for
    // it at 2am to unblock one pull request.
    const file = "tests/unit/zz-typecheck-changed-tests-debt.spec.ts";
    const absolute = path.join(ROOT, file);
    fs.writeFileSync(absolute, 'const broken: number = "still not a number";\nexport default broken;\n', "utf8");
    try {
      const result = run("--base", "HEAD", "--files", file);

      expect(result.status).toBe(2);
      expect(result.stderr).toContain("compiled and failed (exit 2)");
      expect(result.stderr).toContain("this step has no baseline");
      expect(result.stderr).toContain("tests/typecheck/spec-errors.baseline.json");
      expect(result.stderr).toContain("this step does not excuse it");
    } finally {
      fs.rmSync(absolute, { force: true });
    }
  });

  it("says a run that measured nothing is no result, not a compile that failed", () => {
    // The two codes are different first moves, and the words now say which one this is: an error to
    // read in the diff, or a program that measured none of it.
    const result = run("--base", "HEAD", "--files", "tests/helpers/does-not-exist.ts");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no result");
    expect(result.stderr).toContain("not a compile that failed with errors (exit 2)");
  });

  it("fails on a type error in a file it measured, and names the client it measured against", () => {
    // A real file on disk with a real error, so the compile has something to report. Written under
    // tests/unit because that is the tree this step claims, and removed however the run ends.
    const file = "tests/unit/zz-typecheck-changed-tests-fixture.spec.ts";
    const absolute = path.join(ROOT, file);
    fs.writeFileSync(absolute, 'const broken: number = "not a number";\nexport default broken;\n', "utf8");
    try {
      const result = run("--base", "HEAD", "--files", file);

      expect(result.status).toBe(2);
      expect(`${result.stdout}${result.stderr}`).toContain("NEW_ERROR");
      expect(result.stdout).toContain("typecheck-changed-tests: measuring against");
      expect(result.stdout).toContain("node_modules/.prisma/client/index.d.ts");
      expect(result.stdout).toContain("prisma/schema.prisma");
      expect(result.stdout).toContain("measured 1 of 1 changed file(s)");
    } finally {
      fs.rmSync(absolute, { force: true });
    }
  });
});

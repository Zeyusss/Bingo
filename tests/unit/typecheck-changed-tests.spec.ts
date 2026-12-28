// The step that compiles the files under tests/ a PR changes and no project owns.
//
// Three behaviours are pinned here, and each is one this step could lose quietly:
//
// - it measures the changed files under tests/ and not the harness trees, because a `.ts` under
//   `tests/ui/` is a browser script and a `.mjs` anywhere is not something tsc compiles;
// - it counts an error in a file the diff changed as this diff's, and an error elsewhere in the
//   program as somebody else's - the same split the two steps beside it make;
// - it exits non-zero when the diff changed files under tests/ and it measured none of them. That
//   is the row's own subject: a step that can silently measure nothing and print a clean line;
// - it compares the errors it claims against the same baseline the specs step reads, at the count
//   that baseline records, and prints what it excused. That is the decision #2736 made against this
//   step, reversed on the evidence that the recorded debt sat in files this step claims.
// - a compile that finished with errors and printed none this step can read is a no-result run, not a
//   clean one: exit 2 with zero parsed errors is a run that reported something and a step that could
//   not read it.
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const {
  IS_CLAIMED,
  changedTestFiles,
  listedFiles,
  verdict,
  compilerDidNotFinish,
  unreadableCompile,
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
      // No recorded errors, so nothing is excused: this case is about the split by file, not the
      // baseline. The baseline is passed explicitly rather than defaulted, so a caller that forgets
      // it cannot compile into a silent pass.
      { errors: [] },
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

  it("excuses an error the baseline records, and reds the same message a second time", () => {
    // #2736 decided this step would read no baseline, so that a gate could not tolerate debt it had
    // not chosen. That is reversed here on evidence, and the reversal is the subject of this case
    // rather than a deletion: 19 spec files carry recorded errors at master, every one of them is a
    // file this step claims the moment a diff touches it, and #2931 was blocked by four TS2339 in one
    // of them that the step beside it - compiling the same file under the same config - had already
    // excused. What keeps the excusal from being a blanket is the count, so all four shapes are
    // asserted rather than the one that unblocks a pull request.
    const baseline = {
      errors: [
        { file: "tests/unit/a.spec.ts", line: 1, code: "TS2339", message: "Property 'x' does not exist.", count: 1 },
      ],
    };
    const recorded = { file: "tests/unit/a.spec.ts", code: "TS2339", message: "Property 'x' does not exist." };

    // Recorded once, reproduced once: debt the tree already carried, not this diff's.
    const once = verdict(["tests/unit/a.spec.ts"], [recorded], baseline);
    expect(once.added).toEqual([]);
    expect(once.recorded).toBe(1);

    // The same message a second time in the same file: the baseline records one, the file now has
    // two, and the second is this diff's. This is what keeps "touch a spec" from becoming "land
    // anything", so it is the assertion the whole cut rests on.
    const twice = verdict(["tests/unit/a.spec.ts"], [recorded, recorded], baseline);
    expect(twice.added).toHaveLength(1);
    expect(twice.added[0].message).toBe("Property 'x' does not exist.");
    expect(twice.recorded).toBe(1);

    // A message the baseline never recorded is this diff's, even in a file that carries debt.
    const fresh = verdict(
      ["tests/unit/a.spec.ts"],
      [{ ...recorded, message: "Property 'y' does not exist." }],
      baseline,
    );
    expect(fresh.added).toHaveLength(1);
    expect(fresh.recorded).toBe(0);

    // And an error in a file the diff did not touch stays counted, never compared: the baseline is
    // read for the files this diff changed, and the whole-tree step owns the rest.
    const outside = verdict(["tests/unit/a.spec.ts"], [{ ...recorded, file: "tests/unit/b.spec.ts" }], baseline);
    expect(outside.added).toEqual([]);
    expect(outside.elsewhere).toHaveLength(1);
  });

  it("treats a finished compile that printed nothing it can read as no result, not as clean", () => {
    // A diagnostic in a file reads `path(line,col): error TSxxxx`, and that is the only shape
    // parseErrors reads. A config error, a missing lib or an aborted program prints another shape, so
    // a run whose every diagnostic is one of those parses to zero errors - and this step used to print
    // "clean" over it. Measured 2026-12-28 on a box whose TypeScript could not resolve its own lib:
    // exit 2, TS2318 and TS2552 in the output, "clean - 1 changed file(s) measured, no error in any of
    // them", exit 0.
    expect(unreadableCompile(2, [])).toBe(true);

    // The controls, because a predicate that is true for everything is as blind as one that is false
    // for everything: a finished compile that did print a readable error is the ordinary red, and a
    // finished clean compile is the ordinary green. Neither is "unreadable".
    expect(unreadableCompile(2, [{ file: "tests/unit/a.spec.ts", code: "TS2322", message: "x" }])).toBe(false);
    expect(unreadableCompile(0, [])).toBe(false);
    // And an aborted compiler is the other predicate's case, not this one: 134 is a heap abort.
    expect(unreadableCompile(134, [])).toBe(false);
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
      // The comparison is printed before the verdict, so a reader can see which baseline a green or a
      // red was measured against without opening the script.
      expect(result.stdout).toContain("comparing the errors it finds against tests/typecheck/spec-errors.baseline.json");
    } finally {
      fs.rmSync(absolute, { force: true });
    }
  });
});

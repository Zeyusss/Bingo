// The pre-push type-check is only worth its place in the routine if each of its
// three behaviours is one it cannot lose quietly.
//
// The first two cases are the two narrowings, and both are places where the obvious
// implementation passes everything: an unused const in a changed spec has to reach
// the report as a failure (a parser or a filter that drops it prints a clean run),
// and an error the baseline already records has to pass while an unrecorded one in
// the same file does not (a comparison that is skipped, or run against an empty
// baseline, reds every spec that was ever recorded). The third is the exit-0 path:
// no changed specs has to say so out loud, because the failure this script exists to
// stop is a green run that checked nothing. The fourth is that same failure at the
// other end: a check that cannot start exits 2, never 0.
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

const { verdict, verdictLine, changedSpecs, IS_SPEC, compilerDidNotFinish, compile, heapNote, killedRunMessage, silentRunMessage, compareUncompared, readUncomparedBaseline, CannotRun } = require("../../scripts/typecheck-changed-specs");
const { parseErrors } = require("../../scripts/typecheck-specs");

type BaselineEntry = { file: string; code: string; message: string; count: number };

const ROOT = path.join(__dirname, "../..");

// Where the files these cases need on disk go.
//
// Not under `tests/`: `scripts/spec-text-reads.js` walks that whole directory, so a spec written into
// `tests/unit` for the length of one case is a file another spec's scan can see while it runs - which
// is how `main` went red on #3252 with one case failing and nothing in the cut. Outside `tests/`
// nothing scans it. The files are left untracked on purpose rather than ignored: the script finds
// untracked specs with `git ls-files --others`, and `--exclude-standard` drops everything gitignored.
const WORK_ROOT = path.join(ROOT, ".tmp-typecheck");
const workDir = (name: string): string => {
  // The leaf is named before the join, and that is the path guard's shape rather than a style. A
  // `path.join` call carrying a template with an interpolation is a line
  // `scripts/check-test-repo-paths.js` refuses to read: it can see a prefix of the path and would
  // report a clean verdict over the rest. Written this way the line names no file literal at all - the
  // leaf is a directory this run makes, under a root that is not a source directory - so the pass says
  // that instead of refusing.
  //
  // This sentence names the function as `path.join` and not as the call with its bracket on purpose:
  // that pass counts call-shaped tokens inside comments and its count is pinned in
  // tests/unit/test-repo-paths.spec.ts, so prose that spells the call moves a number a case asserts. A
  // pinned count a comment can move is a pin on prose, and every future edit near it would red the
  // suite for nothing.
  const leaf = `${process.pid}-${name}`;
  const dir = path.join(WORK_ROOT, leaf);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const relToRoot = (abs: string): string => path.relative(ROOT, abs).split(path.sep).join("/");

// The directories the cases above make, removed once at the end rather than in each `finally`: most
// cases delete their files and leave the empty directory, which git does not see and a person would.
afterAll(() => {
  fs.rmSync(WORK_ROOT, { recursive: true, force: true });
});
const BASELINE = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/typecheck/spec-errors.baseline.json"), "utf8"));
const CHANGED = "tests/unit/cart-one-price.spec.ts";
const UNTOUCHED = "tests/unit/account-attempt-limiter.spec.ts";

// tsc's own line format, because the parse is part of what is being tested: the
// regex reads `file(line,col): error TSxxxx: message` and nothing else.
const line = (file: string, code: string, message: string, at = 12) => `${file}(${at},7): error ${code}: ${message}`;
const parse = (...lines: string[]) => parseErrors(lines.join("\n"));

// tests/fixtures is shared with every other suite, so the teardown removes the directory only when
// this spec's own file left it empty. A bare rmdir throws ENOTEMPTY inside a finally, which replaces
// the case's own failure with a message about a directory - three cases here did exactly that the
// moment another cut put a file in there - and a recursive remove would take the other suite's
// fixtures with it, which is worse than the throw.
const removeFixturesDirIfEmpty = (dir: string) => {
  try {
    fs.rmdirSync(dir);
  } catch {
    // Not empty, or already gone: either way the directory is not this spec's to remove.
  }
};

describe("the fixture root", () => {
  it("sits outside the directory the spec-text scanner walks, and inside the repository", () => {
    // The property this whole cut rests on, stated directly rather than inferred from a mechanism:
    // `scripts/spec-text-reads.js` walks all of `tests/`, so a fixture directory under it is a file
    // another spec's scan can see while it runs - the flake this file exists to stop. Moving the root
    // reds here with a sentence about the root; the case that reds because the population regex stopped
    // matching is a different mechanism noticing, which is not the same as the property being held.
    const relative = path.relative(ROOT, WORK_ROOT).split(path.sep).join("/");
    expect(relative.startsWith("tests/")).toBe(false);
    // Inside the repository on purpose: the script discovers untracked specs with `git ls-files
    // --others`, which only ever sees files under the working tree.
    expect(relative.startsWith("..")).toBe(false);
    expect(path.isAbsolute(relative)).toBe(false);
  });
});

describe("typecheck-changed-specs", () => {
  it("fails on an unused const in a changed spec, which is the error the lint gate cannot see", () => {
    // The class three cuts in one night missed: eslint sets no-unused-vars to warn,
    // so `const neverUsed = 1` in a spec leaves lint green and the suite green.
    const errors = parse(line(CHANGED, "TS6133", "'neverUsed' is declared but its value is never read."));
    const { added } = verdict({ changed: [CHANGED], errors, baseline: BASELINE });

    expect(added).toEqual([
      { file: CHANGED, code: "TS6133", message: "'neverUsed' is declared but its value is never read." },
    ]);
  });

  it("passes an error the baseline records and fails one it does not, in the same file", () => {
    // The recorded entry is taken from the baseline instead of being named here. Naming one file
    // and one code made this case depend on that entry surviving, and the sweep that emptied the
    // baseline removed the last TS6133 in it - which is the outcome the sweep was for - so the
    // case went red by succeeding. What it tests is the match, not which entry it matched.
    const recorded = BASELINE.errors.find((entry: BaselineEntry) => entry.file !== UNTOUCHED);
    if (!recorded) {
      throw new Error(
        "the baseline records no error outside " + UNTOUCHED + ", so this case has nothing to match a recorded error against and cannot run",
      );
    }
    const sameError = parse(line(recorded.file, recorded.code, recorded.message));
    expect(verdict({ changed: [recorded.file], errors: sameError, baseline: BASELINE }).added).toEqual([]);

    const alsoRecorded = parse(line(recorded.file, "TS9999", "a message the baseline has never seen"));
    const mixed = verdict({ changed: [recorded.file], errors: [...sameError, ...alsoRecorded], baseline: BASELINE });
    expect(mixed.added).toEqual([{ file: recorded.file, code: "TS9999", message: "a message the baseline has never seen" }]);
    expect(mixed.scoped).toHaveLength(2);
  });

  it("never describes a run with an outside error as clean, because that reads as a pass", () => {
    // The defect row 2949: the outside count printed on its own line, then "clean: ..." under it.
    // A cut carrying a real TS2339 in the page its spec imports was signed off a run that said
    // clean, because the error was in a file the branch did not change and the verdict never
    // mentioned it. This config compiles the changed specs AND what they import, so that error is
    // the reason the spec's own type-check cannot be trusted - and the line has to say so.
    const elsewhere = BASELINE.errors.find((entry: BaselineEntry) => entry.file === UNTOUCHED);
    const errors = parse(line(elsewhere.file, elsewhere.code, elsewhere.message));
    const { added, scoped, outside, outsideFiles } = verdict({ changed: [CHANGED], errors, baseline: BASELINE });
    expect(added).toEqual([]);
    expect(outside).toBe(1);
    expect(outsideFiles).toEqual([{ file: elsewhere.file, count: 1 }]);

    const printed = verdictLine({ changedCount: 1, scopedCount: scoped.length, outside, outsideFiles });
    expect(printed).not.toContain("clean");
    // The clause that cost two signatures: "no error in a changed file" was read as the verdict
    // while the error sat in a file the cut had changed. It now says what was compared and how
    // much of it was clean, and never the bare "no error".
    expect(printed).not.toContain("no error in a changed file");
    expect(printed).toContain("1 changed spec file(s) compared, 0 errors in them");
    expect(printed).toContain("1 error(s) in file(s) the changed specs import were NOT compared");

    // And a run with nothing outside still says clean, so the word keeps its meaning.
    expect(verdictLine({ changedCount: 1, scopedCount: 0, outside: 0 })).toContain("clean:");
  });

  it("drops an error in a file the branch did not change, and counts it", () => {
    const elsewhere = BASELINE.errors.find((entry: BaselineEntry) => entry.file === UNTOUCHED);
    expect(elsewhere).toBeTruthy();
    const errors = parse(
      line(CHANGED, "TS9999", "a message the baseline has never seen"),
      line(elsewhere.file, "TS1234", "an error in a file this branch did not touch"),
    );
    const { added, outside } = verdict({ changed: [CHANGED], errors, baseline: BASELINE });

    expect(added.map((entry: BaselineEntry) => entry.file)).toEqual([CHANGED]);
    expect(outside).toBe(1);
  });

  it("compiles a tracked spec the working tree edits, which is the shape a lane hits most", () => {
    // The gate is run before the commit, so a tracked spec edited in the working tree
    // is in neither the branch diff nor the untracked list. The first version of this
    // script missed it and reported clean on a spec it never compiled. The three git
    // calls are injected here so the union is pinned without touching the repo.
    const calls: string[][] = [];
    const fakeGit = (args: string[]) => {
      calls.push(args);
      if (args[0] === "ls-files") return ["tests/unit/untracked.spec.ts", "tests/unit/committed.spec.ts", "README.md"];
      // The revision is the last argument of both diff calls: "origin/master...HEAD"
      // for the branch, a bare "HEAD" for the working tree.
      return args[args.length - 1] === "HEAD" ? ["tests/unit/edited.spec.ts"] : ["tests/unit/committed.spec.ts"];
    };
    expect(changedSpecs({ base: "origin/master", git: fakeGit })).toEqual([
      "tests/unit/committed.spec.ts",
      "tests/unit/edited.spec.ts",
      "tests/unit/untracked.spec.ts",
    ]);
    expect(calls.map((args) => args.slice(0, 2).join(" "))).toEqual([
      "diff --name-only",
      "diff --name-only",
      "ls-files --others",
    ]);
    expect(calls[1]).toEqual(["diff", "--name-only", "--diff-filter=d", "HEAD"]);
  });

  it("turns an empty change set into nothing to check, not into a silent pass", () => {
    // The empty-diff path, in the shape a push to master takes in CI: the base is the
    // merge base of master and HEAD, so on master itself it is HEAD and all three git
    // calls come back empty. Asserted on the change set rather than by spawning,
    // because a spawn here would depend on the developer's working tree being clean.
    const empty = (args: string[]) => {
      expect(args[0]).toMatch(/^(diff|ls-files)$/);
      return [];
    };
    expect(changedSpecs({ base: "HEAD", git: empty })).toEqual([]);
  });

  it("refuses a --files path it cannot use rather than reporting a green with nothing checked", () => {
    // Both shapes of a typo: a path that is not a spec at all, and one that matches
    // the pattern and is not on disk. Dropped silently, either would print NOTHING TO
    // CHECK and exit 0.
    for (const bad of ["scripts/typecheck-changed-specs.js", "tests/unit/notifcation-order-refs.spec.ts"]) {
      const run = spawnSync(process.execPath, ["scripts/typecheck-changed-specs.js", "--files", bad], { cwd: ROOT, encoding: "utf8" });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(bad);
      expect(run.stdout).not.toContain("NOTHING TO CHECK");
    }
  }, 20000);

  it("names the baseline it compared against, and refuses a --baseline with no path", () => {
    // The count a run reports is only readable next to the file it was compared with, and that file
    // used to be settable by an inherited `UNCOMPARED_BASELINE` with nothing in the run saying so.
    // It is a flag now, named on every run, and a flag with nothing after it is refused rather than
    // read as the pinned file - the shape the other arguments already take.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uncompared-named-"));
    const baselinePath = path.join(dir, "named-baseline.json");
    fs.writeFileSync(baselinePath, JSON.stringify({ files: { "tests/unit/a.spec.ts": 1 } }));
    const work = workDir("baseline-named");
    const specPath = path.join(work, "zz-baseline-named.spec.ts");
    fs.writeFileSync(specPath, 'it("pins", () => { expect(1).toBe(1); });\n');
    try {
      const run = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--files", relToRoot(specPath), "--baseline", baselinePath],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(run.stdout).toContain(`uncompared baseline: ${baselinePath}`);

      const empty = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--files", relToRoot(specPath), "--baseline"],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(empty.status).toBe(2);
      expect(empty.stderr).toContain("--baseline needs a path");
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the heap this step was started with when the compile is killed, not a number of its own", () => {
    // The property is the number a reader is told to re-run with after a compile dies. It has to be
    // the flag this process was actually started with: the step runs at 6144 in CI, and a message
    // that says 2048 sends the reader back into the same abort. A step started without a flag says
    // so instead of naming a number it never used, so neither arm pins a literal as wrong.
    const execArgv = process.execArgv;
    try {
      (process as any).execArgv = ["--max-old-space-size=6144", "--enable-source-maps"];
      const calls: any[] = [];
      const run = compile((...args: any[]) => {
        calls.push(args);
        return { status: null, stdout: "", stderr: "" };
      });
      expect(calls).toHaveLength(1);
      const [, argv] = calls[0];
      expect(argv.filter((arg: string) => arg.startsWith("--max-old-space-size="))).toEqual(["--max-old-space-size=6144"]);
      expect(run.heap).toEqual(["--max-old-space-size=6144"]);
      expect(heapNote(run.heap)).toContain("Run it alone, with --max-old-space-size=6144.");
      expect(heapNote(run.heap)).not.toContain("2048");

      (process as any).execArgv = ["--enable-source-maps"];
      const bare = compile(() => ({ status: null, stdout: "", stderr: "" }));
      expect(bare.heap).toEqual([]);
      expect(heapNote(bare.heap)).toContain("started without one");
      expect(heapNote(bare.heap)).not.toContain("--max-old-space-size=");
    } finally {
      (process as any).execArgv = execArgv;
    }
  });

  it("tells a killed or silent reader to re-run with the flag this step was started with", () => {
    // The sentences main() throws, built from the heap compile() reports. The step runs at 6144 in
    // CI, so a message that names 2048 sends the reader back into the same abort; a step started
    // with no flag says so rather than naming a number it never used.
    const heap = ["--max-old-space-size=6144"];
    expect(killedRunMessage(null, heap)).toContain("Run it alone, with --max-old-space-size=6144.");
    expect(killedRunMessage(null, heap)).not.toContain("2048");
    expect(silentRunMessage(heap)).toContain("Run it alone, with --max-old-space-size=6144.");
    expect(silentRunMessage(heap)).not.toContain("2048");
    expect(killedRunMessage(1, [])).toContain("started without one");
    expect(silentRunMessage([])).toContain("started without one");
    expect(silentRunMessage([])).not.toContain("--max-old-space-size=");
  });

  it("treats only a finished compiler run as a result", () => {
    // Measured with --noEmit on this tree: 0 clean, 2 errors reported, 1 a config it
    // could not read, 134 an abort, null a signal. A {0,1} reading would call every
    // red spec a "cannot run"; a {0,2} reading that also accepted 134 would compare a
    // partial list and can read clean.
    expect([0, 2].map(compilerDidNotFinish)).toEqual([false, false]);
    expect([1, 134, 137, null].map(compilerDidNotFinish)).toEqual([true, true, true, true]);
  });

  it("reads the compiler's paths in the same form the changed list uses, which is the seam between the two scripts", () => {
    // verdict filters on exact string equality between error.file and the changed
    // list, so the two scripts agreeing on that form is load-bearing and untested
    // until now. The probe is not a *.spec.ts name, so a crash cannot leave something
    // the suite would collect.
    const probe = "tests/unit/typecheck-changed-specs.probe.ts";
    const config = "tests/tsconfig.probe.tmp.json";
    fs.writeFileSync(path.join(ROOT, probe), "const probeUnused = 1;\nexport {};\n");
    fs.writeFileSync(
      path.join(ROOT, config),
      `${JSON.stringify({ extends: "./tsconfig.specs.json", include: [], files: ["unit/typecheck-changed-specs.probe.ts"] })}\n`,
    );
    try {
      const run = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", config, "--noEmit"], { cwd: ROOT, encoding: "utf8" });
      const errors = parseErrors(`${run.stdout}${run.stderr}`);

      // The status the compiler really returns for a type error, which is what
      // compilerDidNotFinish is built on.
      expect(run.status).toBe(2);
      // cwd-relative with forward slashes, which is what `git diff --name-only`
      // prints and therefore what the changed list holds.
      expect(errors.map((error: { file: string }) => error.file)).toEqual([probe]);
      expect(IS_SPEC(errors[0].file)).toBe(true);
      expect(verdict({ changed: [errors[0].file], errors, baseline: { errors: [] } }).added).toHaveLength(1);
    } finally {
      fs.rmSync(path.join(ROOT, probe), { force: true });
      fs.rmSync(path.join(ROOT, config), { force: true });
    }
  }, 60000);

  it("exits 2 when it cannot run at all, so a check that did not happen is not green", () => {
    const run = spawnSync(process.execPath, ["scripts/typecheck-changed-specs.js", "--base", "refs/heads/no-such-branch"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("CANNOT RUN");
  }, 20000);
});

  it("names the files it did not compare, because a count is not something a reader can act on", () => {
    // Row 3436. The count was printed and the names were dropped, at the one place both were in
    // hand: an error carries its `file`. On two cuts the number was the last word a reader got,
    // and the fallback - compiling those files directly - ran out of memory. The exit code does
    // not move: naming is legibility, and the exit-0 trade for imported debt is deliberate.
    const first = BASELINE.errors.find((entry: BaselineEntry) => entry.file === UNTOUCHED);
    const second = BASELINE.errors.find((entry: BaselineEntry) => entry.file !== UNTOUCHED && entry.file !== CHANGED);
    expect(first && second).toBeTruthy();
    const errors = parse(
      line(first.file, first.code, first.message),
      line(first.file, first.code, first.message, 40),
      line(second.file, second.code, second.message),
    );

    const { outside, outsideFiles } = verdict({ changed: [CHANGED], errors, baseline: BASELINE });
    expect(outside).toBe(3);
    const printed = verdictLine({ changedCount: 1, scopedCount: 0, outside, outsideFiles });
    // Every file, with its own count, in the same line as the verdict.
    expect(printed).toContain(`${first.file} (2)`);
    expect(printed).toContain(`${second.file} (1)`);
    // And the phrase the other cases read is still there, so naming did not replace the verdict.
    expect(printed).toContain("3 error(s) in file(s) the changed specs import were NOT compared");
  });

  it("fails when the un-compared error is in a file this branch changes, because that is the branch's error", () => {
    // The row's own case: the error was in a file the cut changed, the verdict said "no error in a
    // changed file", and two readers signed it. Debt the branch did not add still exits 0 - failing
    // on it would block every pull request - but an error in a file this branch touches is the
    // branch's own, and the exit code has to carry that rather than a reader parsing two clauses.
    // The spec goes under tests/unit and the file it imports under tests/fixtures, and neither
    // choice is free. A fixture under apps/ is listed by the scanners that walk the source tree -
    // check-refund-status-one-writer.js lists a directory and then reads what it listed, and
    // #2513's Unit run threw ENOENT on this path while the finally deleted it. A fixture under
    // tests/unit is worse: `IS_SPEC` matches any .ts under tests/unit, so the imported file would
    // be compiled as a changed spec and the error would stop being "outside" - the case would pass
    // for the wrong reason. tests/fixtures is neither walked by the source scanners nor inside the
    // spec roots, so the error stays un-compared and the file stays this branch's.
    const work = workDir("own-error");
    const specPath = path.join(work, "zz-own-error.spec.ts");
    const importPath = path.join(work, "zz-own-error-import.ts");
    fs.mkdirSync(path.dirname(importPath), { recursive: true });
    fs.writeFileSync(importPath, "export const broken: number = \"not a number\";\n");
    fs.writeFileSync(
      specPath,
      "import { broken } from \"./zz-own-error-import\";\n\nit(\"pins the import\", () => {\n  expect(broken).toBe(1);\n});\n",
    );
    try {
      const run = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--base", "HEAD"],
        { cwd: ROOT, encoding: "utf8" },
      );
      // Both files are untracked, so both are in the touched set; the spec is compiled and the app
      // file's error is outside it but this branch's.
      expect(run.stdout).toContain("in file(s) this branch changes");
      // Touched is not caused: the verdict says the file is one this branch changes, and does not
      // claim the branch put the error there - the baseline covers `tests/` only, so a touched
      // non-spec file can carry older debt.
      expect(run.stdout).toContain("debt in a file this branch touched");
      expect(run.stdout).not.toContain("no error in a changed file");
      expect(run.status).toBe(1);
    } finally {
      fs.rmSync(specPath, { force: true });
      fs.rmSync(importPath, { force: true });
      removeFixturesDirIfEmpty(path.dirname(importPath));
    }
  });

  it("exits 0 when a file this branch changes carries recorded debt at its recorded count", () => {
    // #2873: one added data-testid line in the seller inbox page, a file the baseline records at 1,
    // red the gate with the observed count matching the baseline exactly. The touch rule ran before
    // the comparison, so the baseline was never read and "touched" alone decided the exit code.
    // Touched is not caused, and a count the baseline records is debt the branch moved over.
    //
    // The same fixture shape as the case above it, with one difference that is the whole point: the
    // baseline records this file at the count it carries. Restoring the touch rule ahead of the
    // comparison makes this case exit 1, which is what it is here to catch.
    const work = workDir("touched-recorded");
    const specPath = path.join(work, "zz-touched-recorded.spec.ts");
    const importPath = path.join(work, "zz-touched-recorded-import.ts");
    fs.mkdirSync(path.dirname(importPath), { recursive: true });
    fs.writeFileSync(importPath, "export const broken: number = \"not a number\";\n");
    fs.writeFileSync(
      specPath,
      "import { broken } from \"./zz-touched-recorded-import\";\n\nit(\"pins the import\", () => {\n  expect(broken).toBe(1);\n});\n",
    );
    try {
      const baselinePath = path.join(os.tmpdir(), `uncompared-baseline-${process.pid}-touched.json`);
      fs.writeFileSync(baselinePath, JSON.stringify({ files: { [relToRoot(importPath)]: 1 } }));
      const run = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--base", "HEAD", "--baseline", baselinePath],
        { cwd: ROOT, encoding: "utf8" },
      );
      // Both files are untracked, so both are in the touched set; the error is outside the compiled
      // spec and in a file this branch changes, and the baseline records it at that count.
      expect(run.status).toBe(0);
      // The sentence says which of the two this is, because "not measured here" stopped being true
      // the moment the comparison agreed with the count.
      expect(run.stdout).toContain("debt the branch moved over rather than debt it added");
      expect(run.stdout).toContain("every one at its recorded count");
      expect(run.stderr).not.toContain("OWN_ERROR");
    } finally {
      fs.rmSync(specPath, { force: true });
      fs.rmSync(importPath, { force: true });
      removeFixturesDirIfEmpty(path.dirname(importPath));
      fs.rmSync(path.join(os.tmpdir(), `uncompared-baseline-${process.pid}-touched.json`), { force: true });
    }
  }, 30000);

  it("exits 0 when the only errors are in a file the changed spec imports and the baseline records that file", () => {
    // This case used to pin the opposite policy - imported debt exits 0, because failing on all of
    // it would block every pull request in the tree - and the row it belonged to found the cost of
    // that: the set was named in a sentence, never compared, and grew from one error to three. The
    // policy now is imported debt is fine at its recorded count and nowhere else, so this case pins
    // the recorded half and the two below it pin the unrecorded half.
    //
    // Built as a real run: a spec that imports a file with a type error of its own, compiled by the
    // script itself. The spec file is clean, the error is outside the changed set, so the run is
    // "outside" and the exit code is the thing under test.
    const work = workDir("exit-code-pin");
    const specPath = path.join(work, "zz-exit-code-pin.spec.ts");
    const importPath = path.join(work, "zz-exit-code-pin-import.ts");
    fs.writeFileSync(importPath, "export const broken: number = \"not a number\";\n");
    fs.writeFileSync(
      specPath,
      "import { broken } from \"./zz-exit-code-pin-import\";\n\nit(\"pins the import\", () => {\n  expect(broken).toBe(1);\n});\n",
    );
    try {
      const baselinePath = path.join(os.tmpdir(), `uncompared-baseline-${process.pid}-recorded.json`);
      fs.writeFileSync(baselinePath, JSON.stringify({ files: { [relToRoot(importPath)]: 1 } }));
      const run = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--files", relToRoot(specPath), "--baseline", baselinePath],
        { cwd: ROOT, encoding: "utf8" },
      );
      // The error is in the imported file, so the run counts it and does not say clean. (Naming
      // the file is a separate cut; this case is about the exit code only, and asserting the name
      // here would make it depend on that one.)
      expect(run.stdout).toContain("1 error(s) in file(s) the changed specs import were NOT compared");
      expect(run.stdout).not.toContain("clean:");
      // And the exit code stays 0, because the baseline records this file at this count. The line
      // that says so is printed, so a reader can tell "compared and clean" from "recorded debt".
      expect(run.stdout).toContain("every one at its recorded count");
      expect(run.status).toBe(0);
    } finally {
      fs.rmSync(specPath, { force: true });
      fs.rmSync(importPath, { force: true });
    }
  }, 30000);

  it("says in the evidence file what it did not compare, not only in the line it prints", () => {
    // The evidence file is the machine's view of the run: ci.yml writes it with --evidence-out and
    // the apps step reads it. It carried the compiled files and nothing about the errors the run
    // counted and did not compare, so a reader of the file could not tell this run from one that
    // compared everything it found. That is the same shape as a check whose output fits both a pass
    // and a failure: the distinction existed, in prose, and nowhere a machine reads.
    const work = workDir("evidence-uncompared");
    const specPath = path.join(work, "zz-evidence-uncompared.spec.ts");
    const importPath = path.join(work, "zz-evidence-uncompared-import.ts");
    const evidencePath = path.join(os.tmpdir(), `specs-compiled-uncompared-${process.pid}.json`);
    fs.mkdirSync(path.dirname(importPath), { recursive: true });
    fs.writeFileSync(importPath, "export const broken: number = \"not a number\";\n");
    fs.writeFileSync(
      specPath,
      "import { broken } from \"./zz-evidence-uncompared-import\";\n\nit(\"pins the import\", () => {\n  expect(broken).toBe(1);\n});\n",
    );
    try {
      const baselinePath = path.join(os.tmpdir(), `uncompared-baseline-${process.pid}-evidence.json`);
      fs.writeFileSync(baselinePath, JSON.stringify({ files: { [relToRoot(importPath)]: 1 } }));
      const run = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--files", relToRoot(specPath), "--evidence-out", evidencePath, "--baseline", baselinePath],
        { cwd: ROOT, encoding: "utf8" },
      );
      // Imported debt, none of it in a file the run was told about: the run exits 0 and the file now
      // carries the count, the files, and an empty inDiff - so a consumer can tell the two apart.
      expect(run.status).toBe(0);
      const evidence = JSON.parse(fs.readFileSync(evidencePath, "utf8"));
      expect(evidence.uncompared.errors).toBe(1);
      expect(evidence.uncompared.files).toEqual([{ file: relToRoot(importPath), count: 1 }]);
      expect(evidence.uncompared.inDiff).toEqual([]);
    } finally {
      fs.rmSync(specPath, { force: true });
      fs.rmSync(importPath, { force: true });
      fs.rmSync(evidencePath, { force: true });
      removeFixturesDirIfEmpty(path.dirname(importPath));
    }
  }, 30000);

  it("exits 1 when the changed specs import a file the baseline has never heard of", () => {
    // The realistic regression is a new import bringing a new broken file into the set, not an old
    // file getting worse. A map that only checked the files it records would wave this through.
    const work = workDir("uncompared-new");
    const specPath = path.join(work, "zz-uncompared-new.spec.ts");
    const importPath = path.join(work, "zz-uncompared-new-import.ts");
    const baselinePath = path.join(os.tmpdir(), `uncompared-baseline-${process.pid}-empty.json`);
    fs.writeFileSync(importPath, 'export const broken: number = "not a number";\n');
    fs.writeFileSync(
      specPath,
      'import { broken } from "./zz-uncompared-new-import";\n\nit("pins the import", () => {\n  expect(broken).toBe(1);\n});\n',
    );
    // A map with entries, none of them this file: absence from a non-empty map is the case, because
    // an empty map is refused outright as a comparison against nothing.
    fs.writeFileSync(baselinePath, JSON.stringify({ files: { "apps/elsewhere.ts": 1 } }));
    try {
      const run = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--files", relToRoot(specPath), "--baseline", baselinePath],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("UNCOMPARED_NEW");
      expect(run.stderr).toContain(relToRoot(importPath));
    } finally {
      fs.rmSync(specPath, { force: true });
      fs.rmSync(importPath, { force: true });
      fs.rmSync(baselinePath, { force: true });
    }
  }, 30000);

  it("exits 2, not 0, when the baseline is missing - an unreadable set is no result", () => {
    const work = workDir("uncompared-missing");
    const specPath = path.join(work, "zz-uncompared-missing.spec.ts");
    const importPath = path.join(work, "zz-uncompared-missing-import.ts");
    fs.writeFileSync(importPath, 'export const broken: number = "not a number";\n');
    fs.writeFileSync(
      specPath,
      'import { broken } from "./zz-uncompared-missing-import";\n\nit("pins the import", () => {\n  expect(broken).toBe(1);\n});\n',
    );
    try {
      const absent = path.join(os.tmpdir(), `no-such-baseline-${process.pid}.json`);
      const run = spawnSync(
        process.execPath,
        ["scripts/typecheck-changed-specs.js", "--files", relToRoot(specPath), "--baseline", absent],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("could not be read");
      // The name printed and the file read are the same path, and this is the assertion that holds
      // it: the baseline does not exist, so the refusal has to name the file it tried to read, and
      // the line above names the file the run was told to use. A run that printed one path and read
      // another shows two different paths across these two lines.
      expect(run.stdout).toContain(`uncompared baseline: ${absent}`);
      expect(run.stderr).toContain(`could not be read (${absent})`);
    } finally {
      fs.rmSync(specPath, { force: true });
      fs.rmSync(importPath, { force: true });
    }
  }, 30000);

  it("is per file, not a total: one file gains an error and another loses one, the sum unchanged", () => {
    // The case a future simplification breaks. Two files, two errors, before and after - a map
    // reduced to a number passes this and everything else stays green.
    const recorded = { "apps/a.ts": 1, "apps/b.ts": 1 };
    const findings = compareUncompared(
      [{ file: "apps/a.ts", count: 0 }, { file: "apps/c.ts", count: 2 }],
      recorded,
    );
    expect(findings.map((finding: { kind: string; file: string }) => `${finding.kind} ${finding.file}`)).toEqual([
      "shrank apps/a.ts",
      "new apps/c.ts",
    ]);
    // The sum is the same on both sides, which is the whole point: 2 before, 2 after.
    const before = Object.values(recorded).reduce((sum, count) => sum + count, 0);
    const after = [{ file: "apps/a.ts", count: 0 }, { file: "apps/c.ts", count: 2 }].reduce((sum, entry) => sum + entry.count, 0);
    expect(after).toBe(before);
  });

  it("does not report a recorded file the run never saw - absent is not fixed", () => {
    // A narrowed run compiles the changed specs and their imports. A file outside that closure is
    // absent rather than fixed, the same reason the spec-errors baseline's `fixed` direction is not
    // read here. Reporting it would red every pull request for files it never compiled.
    const findings = compareUncompared([{ file: "apps/a.ts", count: 1 }], { "apps/a.ts": 1, "apps/elsewhere.ts": 3 });
    expect(findings).toEqual([]);
  });

  it("refuses an empty map - a comparison against nothing passes everything", () => {
    const file = path.join(os.tmpdir(), `uncompared-baseline-${process.pid}-emptymap.json`);
    fs.writeFileSync(file, JSON.stringify({ files: {} }));
    try {
      expect(() => readUncomparedBaseline(file)).toThrow(CannotRun);
      expect(() => readUncomparedBaseline(file)).toThrow(/records no files/);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it("refuses a baseline that records a total instead of a map", () => {
    const file = path.join(os.tmpdir(), `uncompared-baseline-${process.pid}-total.json`);
    fs.writeFileSync(file, JSON.stringify({ total: 3 }));
    try {
      expect(() => readUncomparedBaseline(file)).toThrow(CannotRun);
      expect(() => readUncomparedBaseline(file)).toThrow(/records a count per file, never a total/);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it("leaves a fixtures directory that holds another suite's file alone, instead of throwing in the teardown", () => {
    // The collision this file used to cause: tests/fixtures is not this spec's directory, and any cut
    // that puts a file there made the rmdir in three teardowns throw ENOTEMPTY. The throw lands in a
    // finally, so the case reports a directory instead of its own assertion, and a reader sees a
    // failure in a spec the cut never touched. The guard removes the directory only when this spec's
    // file left it empty, and never recursively: a recursive remove would delete the other suite's
    // fixtures, which is the same collision with a worse ending.
    const dir = path.join(ROOT, "tests/fixtures");
    const foreign = path.join(dir, "zz-another-suite-fixture.ts");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(foreign, "export const x = 1;\n");
    try {
      // Another suite's file in there: the directory is not removed, and nothing throws.
      expect(() => removeFixturesDirIfEmpty(dir)).not.toThrow();
      expect(fs.existsSync(foreign)).toBe(true);
    } finally {
      fs.rmSync(foreign, { force: true });
    }

    // And when this spec's own file did leave it empty, it still goes: the guard is a guard, not a
    // no-op. A directory of this case's own, because the real one may still hold someone else's file.
    const own = fs.mkdtempSync(path.join(os.tmpdir(), "fixtures-own-"));
    removeFixturesDirIfEmpty(own);
    expect(fs.existsSync(own)).toBe(false);
  });

describe("the spec project's module detection", () => {
  it("keeps the pin the two changed-file instruments depend on", () => {
    // The pin is load-bearing, not decorative: both instruments override `module` to `esnext`, whose
    // detection default is `auto`, so without this line a spec with no top-level import is a script
    // and two changed specs sharing a top-level name collide into one global scope (TS6200, measured
    // on reopen-refusal-chargeback-lost and reopen-refusal-settled-figure). Removing it reds nothing
    // by itself - the false red needs a diff that touches two colliding files - so this case is the
    // only thing that notices the line going away.
    const config = fs.readFileSync(path.join(__dirname, "../../tests/tsconfig.specs.json"), "utf8");
    // Comments stripped before the match, or the assertion is satisfiable by prose: replacing the
    // option with `// "moduleDetection": "force"` would leave this case green while the pin is gone -
    // and this case is the only thing that notices the line going away. The idiom is the one
    // scripts/typecheck-changed-tests.js uses for the same reason.
    const withoutComments = config
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(withoutComments).toMatch(/"moduleDetection"\s*:\s*"force"/);
  });
});

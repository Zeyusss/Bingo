#!/usr/bin/env node
// Type-check the spec files a branch touches, before the push.
//
// The full spec type-check is `scripts/typecheck-specs.js`, and it cannot be the
// thing a lane runs: it compiles the whole spec tree at a 2048 MB cap and dies on a
// small box, so it is a CI step rather than a habit - which puts what it finds a full
// cycle after the push instead of before it. docs/WORKFLOW.md has the case that makes
// the gap expensive: a spec with two closing braces in the wrong order ran green in
// jest, because the transform transpiles each file with diagnostics off, and tsc
// named it twice. The gate existed in pieces and the command was not part of the push
// routine, which is the whole of this script's reason.
//
//     node --max-old-space-size=2048 scripts/typecheck-changed-specs.js [--base origin/master] [--files a.spec.ts,b.spec.ts]
//
// What it does, in order: the spec files changed against the base (or the list it
// is given), one `prisma generate` so the narrowed run sees the generated client,
// a temporary tsconfig inside the repo that extends the pinned
// tests/tsconfig.specs.json and lists only those files, and the compiler at the
// same 2048 MB cap. The config has to live inside the repo: in /tmp the inherited
// `types: ["jest", "node"]` do not resolve and the run fails with TS2688 before it
// checks anything.
//
// The comparison is NOT reimplemented here. `scripts/typecheck-specs.js` owns it -
// parseErrors, normalise, compare, the baseline file - and this script owns only
// which files. Two copies of a baseline comparison is how the two drift apart, and
// the drift would be silent: one of them would call a recorded error new.
//
// Exit codes, and the difference matters more than the numbers:
//   0  nothing to check (and it says so), or every error in the changed files is
//      one the baseline already records
//   1  an error the baseline does not record, named with its file and code
//   2  the check could not run - git failed, prisma generate failed, the temp
//      config could not be written, a --files path is not a spec that exists, or
//      the compiler did not finish. Never 0: a check that did not happen is the
//      failure mode this script exists for.
//
// What the compiler's own status means is measured, not assumed, because the two
// readings are one line apart and one of them turns a real finding into silence.
// With --noEmit: 0 is clean, 2 is "errors were reported", and 1 is the compiler
// refusing to start at all (a path that does not exist, a bad option). Measured on
// this tree: one TS6133 -> 2, clean -> 0, a missing tsconfig -> 1. An abort is 134
// or a signal, which arrives as a null status. So {0, 2} is a finished run and
// anything else is no result; and a 2 that printed no error line is an abort that
// managed to keep its exit code, which is the same no result.
//
// The baseline's other direction is deliberately not read. `compare` also returns the
// entries this run did not reproduce - `fixed` - and in a narrowed run that is every
// entry for the specs this branch never compiled: not fixed, just not compiled. So
// only `added` is used, and the whole-tree check keeps the stale-entry direction
// against the tree it actually read.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { parseErrors, normalise, compare } = require("./typecheck-specs.js");

const ROOT = path.join(__dirname, "..");
const CONFIG = "tests/tsconfig.specs.json";
const BASELINE = "tests/typecheck/spec-errors.baseline.json";
const TEMP_CONFIG = "tests/tsconfig.changed-specs.tmp.json";
// The spec population: the two test roots, plus the transient directory this repository's own cases
// write fixtures into. `.tmp-typecheck` is outside `tests/` on purpose - `scripts/spec-text-reads.js`
// walks all of `tests/`, and a fixture spec that appears there mid-run is a file another spec's scan
// can see, which is how `main` went red on #3252.
const SPEC = /^(?:tests\/(?:unit|integration)\/.+\.tsx?|\.tmp-typecheck\/.+\.spec\.tsx?)$/;
const IS_SPEC = (file) => SPEC.test(file) && !file.endsWith(".d.ts");

class CannotRun extends Error {}

// {0 clean, 2 errors reported} is a run that finished; see the header for the
// measurement. Everything else - 1 from a config it could not read, 134 from a heap
// abort, null from a signal - is a run with no result, and comparing its output is
// how a partial list reads as clean.
const FINISHED = new Set([0, 2]);
const compilerDidNotFinish = (status) => !FINISHED.has(status);

const git = (args) => {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new CannotRun(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
};

/**
 * The spec files this branch changed, or the list it was given.
 *
 * A path it was given that is not a spec, or does not exist, is refused rather than
 * dropped: `--files` is advertised in the header and in docs/WORKFLOW.md, and a
 * mistyped path that filters to nothing would print NOTHING TO CHECK and exit 0 -
 * a green from a check that examined nothing, which is the defect this file exists
 * to catch. A path that matches the spec pattern but is not on disk would otherwise
 * reach tsc as TS6053, which carries no file(line,col) line and so would land in the
 * no-result path anyway; it is named here so the message says which path.
 */
const changedSpecs = ({ base, files, git: run = git }) => {
  if (files) {
    const rejected = files.filter((file) => !IS_SPEC(file) || !fs.existsSync(path.join(ROOT, file)));
    if (rejected.length > 0) {
      throw new CannotRun(`--files names ${rejected.length} path(s) that are not spec files on disk under tests/unit or tests/integration: ${rejected.join(", ")}. Nothing was type-checked.`);
    }
    return files;
  }
  const committed = run(["diff", "--name-only", "--diff-filter=d", `${base}...HEAD`]);
  // The working tree as well as the commits. A lane edits a spec and runs the gate
  // before committing it, and that spec is in neither the branch diff nor the
  // untracked list - it is tracked and modified, which is `diff HEAD` and nothing
  // else. Without this line the gate is green on the shape a lane hits most, and the
  // first version of this script was exactly that.
  const working = run(["diff", "--name-only", "--diff-filter=d", "HEAD"]);
  // Untracked specs too: a lane that wrote a new spec and has not committed it yet
  // is exactly the lane this runs for.
  const untracked = run(["ls-files", "--others", "--exclude-standard"]);
  return [...new Set([...committed, ...working, ...untracked])].filter(IS_SPEC).sort();
};

/**
 * Every path this branch touched, not only the specs.
 *
 * `changedSpecs` filters to specs because those are what the compiler is pointed at. The verdict
 * needs the unfiltered list: an error in a file this branch changed is this branch's error even
 * when the file is not a spec, and calling it "not compared" without saying whose it is is how a
 * cut's own TS6133 was read as somebody else's debt.
 */
const touchedPaths = ({ base, files, git: run = git }) => {
  if (files) return [...files];
  const committed = run(["diff", "--name-only", "--diff-filter=d", `${base}...HEAD`]);
  const working = run(["diff", "--name-only", "--diff-filter=d", "HEAD"]);
  const untracked = run(["ls-files", "--others", "--exclude-standard"]);
  return [...new Set([...committed, ...working, ...untracked])].sort();
};

/**
 * The root files `tests/tsconfig.specs.json` names outside the tests tree.
 *
 * `files` and `include` are overridden, not merged, by the config below: it sets both so the
 * program holds the changed specs and nothing else. That is what makes the run narrow, and it
 * also drops every root file the pinned config names - which is how a declaration the pinned
 * config had to add for the app projects went missing here. `apps/user-ui/src/utils/
 * axios-request-flags.d.ts` augments axios with the request flags the shared instance reads
 * (`quiet`), so without it a spec that imports a caller reports a declared flag as an unknown
 * property - a config gap, read as a defect in the caller. Carrying the pinned config's `files`
 * forward is the narrow fix: the same declarations the whole-tree check has, and no other file.
 */
const pinnedFiles = (() => {
  const raw = fs.readFileSync(path.join(ROOT, CONFIG), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const parsed = JSON.parse(raw);
  return (parsed.files || []).map((file) => path.relative(path.dirname(path.join(ROOT, TEMP_CONFIG)), path.resolve(path.dirname(path.join(ROOT, CONFIG)), file)).split(path.sep).join("/"));
})();

/**
 * The resolution the narrowed program compiles under, which is the apps' own.
 *
 * The pinned config extends `tsconfig.base.json`, whose `module`/`moduleResolution` are
 * `nodenext` for the services. Every UI app overrides both - `esnext` and `bundler` - because
 * that is how Next builds them, so a spec that imports an app module is compiled here under a
 * resolution the app is never built with. The one place it showed was a relative dynamic import
 * with no extension (`await import('./axiosInstance')` in the two request managers): correct for
 * webpack and for the app's own `tsc -p`, and a TS2835 under `nodenext`. The check then reported
 * an error in a file the branch had only touched, and its own message says "touched is not
 * caused" - the instrument disagreeing with the build, read as a defect in the change.
 *
 * Only the narrowed program is given these. The pinned config stays the measurement of the whole
 * spec tree and is not touched: it compiles the same tree with zero errors under either
 * resolution, so nothing about the ratchet moves.
 *
 * This does not make the program blind: the narrowed compile still resolves the specs, the app
 * modules they import and every type in them. `tests/unit/typecheck-narrowed-resolution.spec.ts`
 * pins both halves - a real type error in a changed spec reds the run, and this resolution is the
 * one the compile uses.
 */
const NARROWED_COMPILER_OPTIONS = {
  module: "esnext",
  moduleResolution: "bundler",
};

const writeTempConfig = (files) => {
  const target = path.join(ROOT, TEMP_CONFIG);
  const relative = files.map((file) => path.relative(path.dirname(target), path.join(ROOT, file)).split(path.sep).join("/"));
  const body = {
    extends: "./tsconfig.specs.json",
    include: [],
    files: [...relative, ...pinnedFiles],
    compilerOptions: NARROWED_COMPILER_OPTIONS,
  };
  try {
    fs.writeFileSync(target, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new CannotRun(`could not write ${TEMP_CONFIG}: ${error.message}`);
  }
  return target;
};

const removeTempConfig = () => {
  try {
    fs.rmSync(path.join(ROOT, TEMP_CONFIG), { force: true });
  } catch {
    // Nothing to do: the file is ignored by git and the next run overwrites it.
  }
};

const generate = () => {
  const cli = path.join(ROOT, "node_modules/prisma/build/index.js");
  if (!fs.existsSync(cli)) throw new CannotRun("node_modules/prisma is not installed, so the generated client the narrowed run needs cannot be produced");
  const result = spawnSync(process.execPath, [cli, "generate"], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new CannotRun(`prisma generate failed: ${(result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" ")}`);
  }
};

// What to tell a reader whose compile was killed or came back silent: the flag this step was started
// with, because that is the flag the process that died was running under. A step started without one
// says so instead of naming a number it never used.
const heapNote = (heap) =>
  heap && heap.length
    ? `Run it alone, with ${heap.join(" ")}.`
    : "Run it alone, and set a heap flag: this step was started without one.";

const compile = (spawn = spawnSync) => {
  const tsc = path.join(ROOT, "node_modules/typescript/bin/tsc");
  if (!fs.existsSync(tsc)) throw new CannotRun("node_modules/typescript is not installed");
  // The heap flag is passed down from this process, so the flag on the command line
  // is the flag the compiler gets rather than a note beside it.
  const heap = process.execArgv.filter((arg) => arg.startsWith("--max-old-space-size"));
  // --listFiles is what makes the evidence a fact about the run: the files this program actually
  // included, rather than the list this script asked for. A spec in the temp config that the
  // program excluded - by an `exclude` in the config, by a `.d.ts` suffix, by anything - does not
  // appear in the listing and so cannot be reported as compiled.
  const result = spawn(process.execPath, [...heap, tsc, "-p", TEMP_CONFIG, "--noEmit", "--listFiles"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  // The heap travels back with the result so the messages a killed or silent run raises can name the
  // flag this process was actually started with, rather than a number of the script's own.
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`, heap };
};

/**
 * What the compiler's output means for this branch.
 *
 * Two narrowings, and both are the reason this is a function and not three lines
 * inside main():
 *
 * 1. An error in a file this branch did not touch is not this branch's. A narrowed
 *    config does not compile the way the full one does - a file pulled in without
 *    its app's tsconfig picks up different ambient types - so out-of-scope lines are
 *    dropped rather than counted.
 * 2. Only `added` is read out of `compare`. Its other half, `fixed`, is entries the
 *    baseline records that the current run did not reproduce, and in a subset run
 *    that is every entry for the other 900-odd specs: not fixed, just not compiled.
 *    The full check owns that direction, against the whole tree.
 */
const verdict = ({ changed, errors, baseline }) => {
  const inScope = new Set(changed);
  const scoped = errors.filter((error) => inScope.has(error.file));
  const { added } = compare(scoped, baseline);
  // The files, not only their number. Both were already in hand here - an error carries its
  // `file` - and only the count survived into the verdict line, so a reader was told that two
  // errors sat somewhere they could not see and had no way to go and look. Naming them is a
  // formatting change: it compares nothing further and changes no exit code.
  const outsideByFile = new Map();
  for (const error of errors) {
    if (inScope.has(error.file)) continue;
    outsideByFile.set(error.file, (outsideByFile.get(error.file) ?? 0) + 1);
  }
  const outsideFiles = [...outsideByFile.entries()]
    .map(([file, count]) => ({ file, count }))
    .sort((a, b) => a.file.localeCompare(b.file));
  return { added, scoped, outside: errors.length - scoped.length, outsideFiles };
};

const loadBaseline = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, BASELINE), "utf8"));
  } catch (error) {
    throw new CannotRun(`could not read ${BASELINE}: ${error.message}`);
  }
};

// What this run knows, in one line, and never more than it knows.
//
// The config below compiles exactly the changed specs and what they import, so a file "outside the
// changed set" here is a file one of those specs reaches: its errors are not another branch's debt,
// they are the reason the changed spec's own type-check cannot be trusted. They are still not
// compared - the baseline covers the ones that predate the branch - and the run still exits 0,
// because failing on that debt would block every pull request. What it may not do is call itself
// clean: a run whose only errors were in an imported file read as a pass, and that is how a cut
// carrying a real TS2339 in the page its spec imports was signed.
// The uncompared imports, recorded per file rather than as a total. A total is the wrong instrument:
// one file can gain an error while another loses one and the sum never moves, which is the shape a
// future simplification would leave green. This map is the population the run's verdict line names,
// and the three ways it can move are all red - a file with more errors than recorded, a file the map
// has never heard of, and a file with fewer than recorded, because an entry that is too high silently
// permits the regression back up to it.
//
// What is NOT red is a file in the map this run never saw. A narrowed run compiles the changed specs
// and their imports, so a file outside that closure is absent rather than fixed - the same reason the
// spec-errors baseline's `fixed` direction is not read here.
const UNCOMPARED_BASELINE = "tests/typecheck/uncompared-imports.baseline.json";

// The file this run compares against. A flag rather than an environment variable, for the reason
// `--require-signatures` is a flag: a variable is inherited, so a value left in a shell would
// change the baseline a typecheck was measured against and nothing in the run would say so. That
// is worse than a threshold, because the number still looks like a number.
const baselineArgument = (() => {
  const at = process.argv.indexOf("--baseline");
  if (at === -1) return null;
  const value = process.argv[at + 1];
  if (!value || value.startsWith("--")) {
    console.error(
      "typecheck-changed-specs: --baseline needs a path; refusing rather than comparing against the pinned file by accident.",
    );
    process.exit(2);
  }
  return value;
})();
const BASELINE_PATH = baselineArgument ? path.resolve(baselineArgument) : path.join(ROOT, UNCOMPARED_BASELINE);
// How the file is named in the messages, so that every sentence about the comparison names the file
// this run actually read rather than the pinned one it may not have.
const BASELINE_LABEL = BASELINE_PATH.startsWith(`${ROOT}${path.sep}`)
  ? path.relative(ROOT, BASELINE_PATH)
  : BASELINE_PATH;

const compareUncompared = (outsideFiles, recorded) => {
  const findings = [];
  for (const entry of outsideFiles) {
    const before = recorded[entry.file];
    if (before === undefined) {
      findings.push({ kind: "new", file: entry.file, actual: entry.count, recorded: null });
    } else if (entry.count > before) {
      findings.push({ kind: "grew", file: entry.file, actual: entry.count, recorded: before });
    } else if (entry.count < before) {
      findings.push({ kind: "shrank", file: entry.file, actual: entry.count, recorded: before });
    }
  }
  return findings;
};

const readUncomparedBaseline = (file = path.join(ROOT, UNCOMPARED_BASELINE)) => {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new CannotRun(
      `the uncompared-imports baseline could not be read (${file}): ${error.message}. A gate that cannot read the set it compares has nothing to compare, so this is no result rather than a clean one.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CannotRun(`the uncompared-imports baseline is not JSON (${file}): ${error.message}`);
  }
  if (!parsed || typeof parsed.files !== "object" || parsed.files === null || Array.isArray(parsed.files)) {
    throw new CannotRun(
      `the uncompared-imports baseline has no files map (${file}). It records a count per file, never a total: a total cannot tell one file gaining an error from another losing one.`,
    );
  }
  // A map with no entries is the green-over-nothing state the missing file is refused for, one step
  // later: every run would compare against nothing, pass, and read as though the set had been checked.
  if (Object.keys(parsed.files).length === 0) {
    throw new CannotRun(
      `the uncompared-imports baseline records no files (${file}). An empty map is not a clean tree - it is a comparison against nothing, which every run passes.`,
    );
  }
  for (const [name, count] of Object.entries(parsed.files)) {
    if (!Number.isInteger(count) || count < 1) {
      throw new CannotRun(`the uncompared-imports baseline records ${JSON.stringify(count)} for ${name}, and a count is a whole number of at least 1`);
    }
  }
  return parsed.files;
};

const verdictLine = ({ changedCount, scopedCount, outside, outsideFiles = [], outsideInDiff = [], recorded = null }) => {
  // The first clause may not say "no error" while anything was left un-compared: two readers took
  // that clause as the verdict on a head whose error was in a file the cut had changed, and signed
  // it. The clause now says what was compared and how much of it was clean, and the un-compared
  // population is named with its own verdict.
  const compared = scopedCount === 0
    ? `${changedCount} changed spec file(s) compared, 0 errors in them`
    : `${scopedCount} error(s) in changed file(s), every one recorded by the baseline`;
  if (outside > 0) {
    const named = outsideFiles.length
      ? `: ${outsideFiles.map((entry) => `${entry.file} (${entry.count})`).join(", ")}`
      : "";
    // A touched file the baseline records at its own count is debt the branch moved over, and the
    // sentence has to say which of the two it is. "Not measured here" was true while the touch rule
    // decided before the baseline was read; it is false once the comparison has agreed with the count.
    const allRecorded = recorded !== null && outsideInDiff.every((entry) => recorded[entry.file] === entry.count);
    const own = outsideInDiff.length
      ? `; ${outsideInDiff.reduce((sum, entry) => sum + entry.count, 0)} of them in file(s) this branch changes (${outsideInDiff
          .map((entry) => `${entry.file} (${entry.count})`)
          .join(", ")}) - ${
          allRecorded
            ? "every one at the count the baseline records, so this is debt the branch moved over rather than debt it added"
            : "debt in a file this branch touched, and whether the branch caused it is not measured here"
        }`
      : "; none of them in a file this branch changes, so that is debt this branch did not add";
    return `${compared}; ${outside} error(s) in file(s) the changed specs import were NOT compared${named}${own}`;
  }
  return `clean: ${changedCount} spec file(s), ${scopedCount === 0 ? "no error reported" : `${scopedCount} error(s) reported, every one recorded by the baseline`}`;
};

const argument = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
};

/**
 * What this run compiled, written where the apps step can read it.
 *
 * The apps step may call a changed spec "not applicable" only if the spec type-check actually ran
 * over it, so the fact has to travel: this file is that fact, and it is written after the compiler
 * finished rather than from the input list, because the input list is a claim about what was
 * intended and this is a claim about what happened. `base` travels with it so a file left over from
 * an earlier diff is refused rather than believed.
 */
const writeEvidence = (file, { base, head, files, ran, uncompared }) => {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ base, head, ran, files, ...(uncompared ? { uncompared } : {}) }, null, 2)}\n`);
};

/**
 * The files the compiler actually included, as repo-relative paths.
 *
 * `--listFiles` prints one absolute path per line ahead of the diagnostics; anything with an
 * extension is a file, so a diagnostic line (`path(line,col): error TSxxxx`) is excluded by the
 * shape it starts with rather than by guessing at the listing.
 */
const listedFiles = (output) =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(ROOT))
    .map((line) => path.relative(ROOT, line).split(path.sep).join("/"));

// The two sentences a reader gets when the compiler did not finish or came back silent. Both name the
// heap this step was started with, so the flag a re-run copies is the flag the dead process had.
const killedRunMessage = (status, heap) =>
  `the compiler exited ${status ?? "null (killed by a signal)"}, which is not a finished run (0 is clean, 2 is errors reported). A heap abort looks exactly like this. ${heapNote(heap)}`;

const silentRunMessage = (heap) =>
  `the compiler reported errors (exit 2) and printed no error line, so there is nothing to compare. ${heapNote(heap)}`;

const main = () => {
  const base = argument("base", "origin/master");
  const files = argument("files", null);
  const evidenceOut = argument("evidence-out", null);
  const head = (() => {
    try {
      return git(["rev-parse", "HEAD"])[0] ?? null;
    } catch {
      return null;
    }
  })();
  if (files !== null && files.trim() === "") throw new CannotRun("--files was given with no paths");
  const changed = changedSpecs({ base, files: files ? files.split(",").map((file) => file.trim()).filter(Boolean) : null });

  if (changed.length === 0) {
    // Green, and loud about why: a non-spec branch has nothing here to check, and a
    // gate that reds on it is a gate people turn off. The evidence says so - an empty list
    // that a later step can tell apart from no list at all.
    writeEvidence(evidenceOut, { base, head, files: [], ran: false });
    console.log(`NOTHING TO CHECK: no spec files changed against ${base}, so nothing was type-checked.`);
    return 0;
  }

  console.log(`${changed.length} spec file(s) changed against ${base}; type-checking them with ${CONFIG}`);
  for (const file of changed) console.log(`  ${file}`);
  // What this run will compare against, printed before the compiler rather than after the verdict:
  // a count is only readable next to the file it was compared with, and the file used to be
  // settable by an inherited `UNCOMPARED_BASELINE` with nothing in the run saying so. Printed here
  // so it is named on every run that gets this far, including one the compiler aborts - the ground
  // belongs to the run, not to the branch of it that happened to read the file.
  console.log(`  uncompared baseline: ${BASELINE_PATH}`);

  generate();
  writeTempConfig(changed);
  const run = compile();
  // Written only when the compiler finished: a run that aborted proves nothing about these files,
  // and evidence from it would let the apps step report a skip over a spec nobody compiled.
  // Evidence is the intersection of what was asked for and what the program included, so a spec
  // the compiler skipped is not reported as compiled.
  const included = new Set(listedFiles(run.output));
  const compiled = changed.filter((file) => included.has(file));
  if (!compilerDidNotFinish(run.status)) {
    writeEvidence(evidenceOut, { base, head, files: compiled, ran: true });
  }
  const errors = parseErrors(run.output).map((error) => ({ ...error, message: normalise(error.message, ROOT) }));

  if (compilerDidNotFinish(run.status)) {
    throw new CannotRun(killedRunMessage(run.status, run.heap));
  }
  if (run.status === 2 && errors.length === 0) {
    // A 2 that printed nothing: the abort kept its exit code. Reporting "clean" here
    // is the defect this file exists for.
    throw new CannotRun(silentRunMessage(run.heap));
  }

  const { added, scoped, outside, outsideFiles } = verdict({ changed, errors, baseline: loadBaseline() });

  // The un-compared errors are split by whether this branch touches the file. Debt this branch did
  // not add is printed and does not fail the run - failing on it would block every pull request -
  // but an error in a file the branch changes is the branch's own, and the exit code carries that
  // verdict instead of leaving a reader to parse two clauses.
  // `--files` names what to compile; `--touched` names what the branch changed. The two differ
  // when the set is an affected set rather than the diff - the specs a change reaches are mostly
  // files the branch did not touch - and without the second flag an error in a source file this
  // branch changed is classified as debt. Default stays the old behaviour: without `--touched`, a
  // `--files` run compares against the files it was given.
  const touchedBase = argument("touched", null);
  const touched = new Set(touchedBase ? touchedPaths({ base: touchedBase }) : touchedPaths({ base, files }));
  const outsideInDiff = outsideFiles.filter((entry) => touched.has(entry.file));

  // The evidence is the machine's view of this run, and until now it said only which specs were
  // compiled - so a reader of the file could not tell a run that compared everything it found from
  // one that left N errors un-compared, which is the distinction the verdict line makes in prose.
  // Written a second time rather than moved: the first write records what the compiler proved even
  // if the baseline read below throws, and this one adds what the run did not compare.
  if (!compilerDidNotFinish(run.status)) {
    writeEvidence(evidenceOut, {
      base,
      head,
      files: compiled,
      ran: true,
      uncompared: {
        errors: outside,
        files: outsideFiles.map((entry) => ({ file: entry.file, count: entry.count })),
        inDiff: outsideInDiff.map((entry) => ({ file: entry.file, count: entry.count })),
      },
    });
  }

  // Errors in files the changed specs import are counted, never compared - the same stance the
  // whole-tree check takes about files outside the spec scopes. The verdict line carries the count
  // so the number is visible rather than silently dropped, and so the run cannot read as a pass.
  if (added.length === 0) {
    // Read before anything is printed: a missing baseline is a no-result, and a run that printed a
    // clean verdict and then failed would be the same sentence nobody reads, one line earlier.
    const recorded = readUncomparedBaseline(BASELINE_PATH);
    console.log(
      verdictLine({ changedCount: changed.length, scopedCount: scoped.length, outside, outsideFiles, outsideInDiff, recorded }),
    );
    // The comparison runs before anything about the diff decides the exit code. It used to be the
    // other way round: a file this branch touched red the run on the way past, so a one-line change
    // to a file the baseline already records failed on a count that matched (#2873), and the
    // baseline - which held the right number - was never read. Touched is not caused, and the count
    // the baseline records is the one measurement this gate has of that set.
    const findings = compareUncompared(outsideFiles, recorded);
    if (findings.length > 0) {
      for (const finding of findings) {
        const line = finding.kind === "new"
          ? `UNCOMPARED_NEW     ${finding.file}  ${finding.actual} error(s), and the baseline has no entry for this file`
          : finding.kind === "grew"
            ? `UNCOMPARED_GREW    ${finding.file}  ${finding.actual} error(s), baseline records ${finding.recorded}`
            : `UNCOMPARED_SHRANK  ${finding.file}  ${finding.actual} error(s), baseline records ${finding.recorded} - lower the entry in ${BASELINE_LABEL}`;
        console.error(`  ${line}`);
      }
      console.error(
        `${findings.length} file(s) in the uncompared set moved against ${BASELINE_LABEL}. That set is debt in files the changed specs import: it is named in the verdict line and never compared, so this is the one place it is measured. Fix the errors, or change the recorded count in a commit that says why.`,
      );
      return 1;
    }
    if (outside > 0) {
      console.log(`uncompared-imports: ${outsideFiles.length} file(s) with ${outside} error(s), every one at its recorded count in ${BASELINE_LABEL}`);
    }
    return 0;
  }
  for (const entry of added) {
    console.error(`  NEW_ERROR  ${entry.file}  ${entry.code} ${entry.message}`);
  }
  console.error(`${added.length} error(s) the baseline does not record, in ${new Set(added.map((entry) => entry.file)).size} changed file(s).`);
  return 1;
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof CannotRun ? `CANNOT RUN: ${error.message}` : error?.stack ?? String(error));
    process.exitCode = 2;
  } finally {
    removeTempConfig();
  }
}

module.exports = {
  compareUncompared,
  readUncomparedBaseline,
  UNCOMPARED_BASELINE,
  compile,
  heapNote,
  killedRunMessage,
  silentRunMessage, changedSpecs, touchedPaths, verdict, verdictLine, IS_SPEC, CannotRun, compilerDidNotFinish };

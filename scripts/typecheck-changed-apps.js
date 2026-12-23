#!/usr/bin/env node
// Type-check the app and package projects a branch touches, before the push.
//
// The gap, measured twice on 2026-12-13: a cut in apps/admin-ui gave its row type
// two `createdAt` fields, and another in apps/order-service imported `unset` a second
// time. Both were TS2300 duplicates. Jest strips types, scripts/typecheck-changed-specs.js
// compiles spec files only, and eslint keeps no-unused-vars at "warn", so every gate
// either lane ran was green and honest while neither could see an interface. `npm run
// typecheck` covers all sixteen projects and is the right check; it is not what a lane
// runs before a push, and a green that names a set it did not measure is how a
// duplicate declaration reaches master.
//
//     node --max-old-space-size=2048 scripts/typecheck-changed-apps.js [--base origin/master] [--files a.ts,b.ts]
//
// What it does, in order: the changed paths (committed against the base, the working
// tree, and untracked files), the projects that cover them, then one `tsc --noEmit` per
// project at the same 2048 MB cap the other two type-check gates use. The chosen set is
// printed before the compiler runs, always, including when it is empty: "nothing to
// check" is a fact worth reading in the log, and a green that does not name its set is
// the defect this file exists to close.
//
// The comparison is by file, not by count. An error in a file this branch touched is a
// finding; an error anywhere else in the same project is counted and printed and fails
// nothing. A count would make one new error invisible behind a pre-existing one -
// order-service reports errors against a stale generated client on some checkouts, and
// "25 errors" reads the same before and after a cut adds the twenty-sixth.
//
// The project list is not a second copy. scripts/typecheck-lib.js owns it (planFor) and
// this file only decides which of those projects a path belongs to, so a project added
// to CI is covered here without an edit. A path under apps/ or packages/ that belongs to
// no project is refused rather than skipped: an unmapped path is a gap in this script,
// not a clean project, and the one thing it must not do is report a green for it.
//
// Exit codes: 0 an empty diff - a push, where there is no pull request to check - or every
// error is in a file the branch did not touch; 1 an error in a file the branch touched, named
// with file and code; 2 the check could not run - git failed, a changed path under apps/ or
// packages/ maps to no project, or the compiler did not finish; 3 the diff has files and none
// of them belongs to a project here, so nothing was compiled. Never 0 for a check that did
// not happen - and 3 is the shape that used to be 0: a spec-only pull request chose no
// project, compiled nothing, and the step read green, which is how a spec reading a key the
// type had erased reached a review. 3 is not a failure and not a pass: the specs changed, the
// changed-specs step compiled them, and no project owns anything they import. The workflow turns
// it into a skipped step, which shows in the run and in the checks list. An empty diff stays 0,
// and so does a diff with no spec and nothing under apps/ or packages/ - docs, a workflow, a
// script. A test file the changed-specs step did not compile is 2: nothing looked at it, and
// saying so is the point. Which files it compiled is read from the evidence that step writes
// (--specs-evidence), never inferred from a path pattern - a pattern cannot know that the other
// check excludes declaration files, and it does.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { parseErrors } = require("./typecheck-specs.js");
const { planFor } = require("./typecheck-lib.js");

const ROOT = path.join(__dirname, "..");
const COVERED_DIRS = ["apps/", "packages/"];
// The generated client every project compiles against.
const PRISMA_DIR = "prisma/";
// The file that defines what "the specs type-check" means. A diff that changes it changes the
// instrument every other check reads, and nothing else in this workflow measures that.
const SPECS_CONFIG = "tests/tsconfig.specs.json";

// {0 clean, 2 errors reported} is a finished compiler run; anything else - 1 from a
// config it could not read, 134 from a heap abort, null from a signal - is no result.
// The measurement is the same one scripts/typecheck-changed-specs.js records, and it
// is repeated here rather than imported because that file's copy is not exported.
const FINISHED = new Set([0, 2]);
const compilerDidNotFinish = (status) => !FINISHED.has(status);

class CannotRun extends Error {}

const git = (args) => {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new CannotRun(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
};

/** Every project CI type-checks, from the one list that defines them. */
const plan = () => {
  const services = fs
    .readdirSync(path.join(ROOT, "apps"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  return planFor(services).checked;
};

/**
 * The owner directory of a project: apps/<name> or packages/<name>.
 *
 * A path belongs to the project whose owner directory contains it. Longest prefix
 * wins, so a nested directory that also has a config cannot be shadowed by a parent.
 */
const ownerOf = (config) => config.split("/").slice(0, 2).join("/");

/**
 * A package with its own tsconfig that planFor does not name.
 *
 * planFor covers the sixteen steps CI runs. packages/error-handler and
 * packages/middleware are compiled through the services that import them, so they are
 * not steps of their own - but a change there still has a project that can check it,
 * and picking it is better than reporting that nothing covers the path.
 */
const fallbackProject = (dir, projects) => {
  if (projects.some((project) => ownerOf(project.config) === dir)) return null;
  const config = `${dir}/tsconfig.json`;
  // The `source` field is what every other entry carries and what the coverage assertion below
  // reads. Without it this entry could compile a solution file - `files: []` and a reference -
  // and pass in silence, which is the shape ci.yml already asserts against sixteen times.
  return fs.existsSync(path.join(ROOT, config)) ? { kind: "package", name: dir, config, source: `/${dir}/` } : null;
};

/**
 * Whether a project's own sources mention a shared package.
 *
 * A change to a shared package breaks the apps that compile it, not the package's own
 * project: renaming an export in packages/utils reports nothing under
 * packages/utils/tsconfig.browser.json and two errors under
 * apps/seller-service/tsconfig.app.json. So the consumers are chosen too, and they are
 * found the way a reader would find them - by looking for the import - rather than
 * from a list that would go stale the first time a new service imported the package.
 */
const mentions = (dir, needles) => {
  const stack = [path.join(ROOT, dir)];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".next" && entry.name !== "dist") stack.push(full);
        continue;
      }
      if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) continue;
      let text;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (needles.some((needle) => text.includes(needle))) return true;
    }
  }
  return false;
};

/**
 * Every app or service project whose sources name a module of this package.
 *
 * Narrowed to the module where the change allows it: a change to
 * packages/utils/order-status.ts chooses the apps that name
 * `@packages/utils/order-status`, not every app that names `@packages/utils`, because
 * the wider scan cost 15 projects and 66 seconds for one file. A change to a file that
 * cannot be imported by name (package.json, a tsconfig, an index) falls back to the
 * package-level scan, which is the safe direction.
 */
const consumersOf = (owner, projects, { module } = {}) => {
  const needles = module ? [`@${owner}/${module}`, `${owner}/${module}`] : [`@${owner}`, `${owner}/`];
  return projects.filter(
    (project) => project.config.startsWith("apps/") && mentions(ownerOf(project.config), needles),
  );
};

/**
 * The projects that cover the changed paths, plus the paths no project covers.
 *
 * Three rules, and each one is a way the obvious version reported a green over
 * something it had not compiled:
 *
 *   - a path under apps/ or packages/ belongs to its owner's project, and a package
 *     that has its own tsconfig but is not a CI step still gets checked - the fallback
 *     project has to survive the ordering below, or the refusal that depends on it is
 *     dead code that prints "nothing to check" instead;
 *   - a change to a shared package also chooses the projects that import it, because
 *     the breakage is downstream of the package and the package's own project cannot
 *     see it;
 *   - a change under prisma/ chooses every project: the generated client is what all
 *     of them compile against, so it is the one path outside apps/ and packages/ that
 *     can break all of them at once.
 *
 * A path outside all three is not a gap on its own: docs and scripts belong to no project,
 * and the spec gate compiles the spec tree. But a spec is not nothing - it imports the code it
 * exercises, and that code is a project. So a changed spec also chooses the projects it
 * imports, and only those: a spec's import graph is a handful of files, not the whole app, so
 * this is the one scan in this file that is cheap by construction. Without it a spec-only pull
 * request chose no project at all, and the step that exists to catch a spec reading a type the
 * source had erased reported a pass without compiling anything.
 */
/** A module specifier in a spec: an import, a require, a dynamic import, a jest.mock. */
const MODULE_SPECIFIER = /(?:from\s+|require\(\s*|import\(\s*|jest\.mock\(\s*)["']([^"']+)["']/g;

/** The repo-relative file a specifier names, when it names one that exists. */
const resolveSpecifier = (fromFile, specifier) => {
  const aliased =
    specifier.startsWith("@apps/") || specifier.startsWith("@packages/") ? specifier.slice(1) : null;
  if (!aliased && !specifier.startsWith(".")) return null;
  const base = aliased ?? path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`, `${base}/index.tsx`];
  return candidates.find((candidate) => fs.existsSync(path.join(ROOT, candidate))) ?? null;
};

/**
 * The app and package files the changed specs import.
 *
 * A spec that exercises a service is a change to what that service promises, and the project
 * that compiles it is the one that can disagree. This reads the spec's own imports rather than
 * guessing from its path: the file name says nothing about which app it drives, and a list kept
 * beside the specs would go stale on the first new one. Imports that name no file - a node
 * builtin, a package under node_modules - resolve to null and are skipped.
 */
const specImportPaths = (changed, { read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8") } = {}) => {
  const found = new Set();
  for (const file of changed) {
    if (!/^tests\/(unit|integration)\/.*\.(ts|tsx)$/.test(file)) continue;
    let text;
    try {
      text = read(file);
    } catch {
      continue;
    }
    for (const match of text.matchAll(MODULE_SPECIFIER)) {
      const resolved = resolveSpecifier(file, match[1]);
      if (resolved && COVERED_DIRS.some((dir) => resolved.startsWith(dir))) found.add(resolved);
    }
  }
  return [...found].sort();
};

/**
 * The chosen set plus the projects the changed specs import.
 *
 * Owner only, no consumer scan: a spec imports one module of a shared package, and running the
 * downstream scan for that would choose every service that names the package - fifteen projects
 * and a minute of compiling for one test file. The spec's own project is the one whose types it
 * is written against, which is the disagreement worth catching.
 */
const addSpecProjects = (chosen, imported, projects) => {
  const merged = new Map(chosen.map((project) => [project.config, project]));
  for (const file of imported) {
    const owner = file.split("/").slice(0, 2).join("/");
    const own = projects.find((candidate) => ownerOf(candidate.config) === owner) ?? fallbackProject(owner, projects);
    if (own && !merged.has(own.config)) merged.set(own.config, own);
  }
  const ordered = projects.filter((project) => merged.has(project.config));
  const rest = [...merged.values()]
    .filter((project) => !projects.includes(project))
    .sort((left, right) => left.config.localeCompare(right.config));
  const result = [...ordered, ...rest];
  Object.defineProperty(result, "consumerScan", { value: chosen.consumerScan, enumerable: false });
  Object.defineProperty(result, "specImports", { value: imported.length, enumerable: false });
  return result;
};

/**
 * The specs the changed-specs step actually compiled, read from the file it wrote.
 *
 * Not inferred from a path pattern: that was tried and it was wrong. scripts/typecheck-changed-specs.js
 * excludes declaration files from its own selection (`IS_SPEC` ends with `.d.ts`), so a changed
 * `tests/unit/x.d.ts` matched the pattern, was never compiled by anything, and this step called it
 * accounted for and showed a skip over it. A pattern describes what a file looks like; the evidence
 * describes what ran.
 *
 * Everything here fails closed. No flag, no file, a file that is not this evidence, or evidence for
 * a different base is not an empty answer - it is the absence of one, and the caller reports a
 * changed spec it cannot account for rather than skipping it.
 */
const readSpecsEvidence = (file, base) => {
  if (!file) {
    throw new CannotRun(
      "no --specs-evidence was given, so nothing is known about which specs the changed-specs step compiled; a changed spec is not accounted for without it",
    );
  }
  if (!fs.existsSync(file)) {
    throw new CannotRun(
      `no evidence at ${file}: the changed-specs step did not report what it compiled, so no changed spec is accounted for`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new CannotRun(`${file} is not the evidence the changed-specs step writes, so nothing is accounted for`);
  }
  if (!parsed || !Array.isArray(parsed.files)) {
    throw new CannotRun(`${file} carries no file list, so nothing is accounted for`);
  }
  if (parsed.base && base && parsed.base !== base) {
    throw new CannotRun(
      `the evidence at ${file} is for ${parsed.base}, not ${base} - it is left over from another diff and nothing is accounted for by it`,
    );
  }
  const head = (() => {
    try {
      return git(["rev-parse", "HEAD"])[0] ?? null;
    } catch {
      return null;
    }
  })();
  if (parsed.head && head && parsed.head !== head) {
    throw new CannotRun(
      `the evidence at ${file} was written at ${parsed.head}, not ${head} - it describes another head, and nothing is accounted for by it`,
    );
  }
  return new Set(parsed.files);
};

const projectsFor = (changed, projects, { consumers = consumersOf } = {}) => {
  const chosen = new Map();
  const extra = [];
  const unmapped = [];
  let all = false;
  let scanned = false;
  for (const file of changed) {
    if (file.startsWith(PRISMA_DIR)) {
      all = true;
      continue;
    }
    if (!COVERED_DIRS.some((dir) => file.startsWith(dir))) continue;
    const owner = file.split("/").slice(0, 2).join("/");
    const own = projects.find((candidate) => ownerOf(candidate.config) === owner) ?? fallbackProject(owner, projects);
    if (!own) {
      unmapped.push(file);
      continue;
    }
    if (!chosen.has(own.config)) chosen.set(own.config, own);
    // Any package is shared: the plan names two as browser packages and the rest are
    // compiled through their importers, and all of them break downstream first.
    if (owner.startsWith("packages/")) {
      scanned = true;
      const named = importableName(file, owner);
      // A module the package's own index re-exports is reached through the package:
      // packages/error-handler/generic-messages.ts is named directly by nobody, and
      // the module-level needle dropped seven services when it was used for it.
      const module = named && !reExportedByIndex(owner, named) ? named : null;
      for (const consumer of consumers(owner, projects, { module })) {
        if (!chosen.has(consumer.config)) chosen.set(consumer.config, consumer);
      }
    }
  }
  if (unmapped.length > 0) {
    throw new CannotRun(
      `no project covers ${unmapped.length} changed path(s) under apps/ or packages/: ${unmapped.join(", ")}. That is a gap in this script, not a clean project, so nothing was type-checked.`,
    );
  }
  if (all) return [...projects];
  // Whether a consumer scan contributed: the printed line says so, because the scan is a
  // substring search and the set is a lower bound rather than a proof of completeness.
  // Plan order first, so the same set reads the same in every log; a fallback package
  // is not in the plan and is appended after it, by config.
  const ordered = projects.filter((project) => chosen.has(project.config));
  const fallbacks = [...chosen.values()]
    .filter((project) => !projects.includes(project))
    .sort((left, right) => left.config.localeCompare(right.config));
  const result = [...ordered, ...fallbacks, ...extra];
  Object.defineProperty(result, "consumerScan", { value: scanned, enumerable: false });
  return result;
};

/** The line that names what was measured. Printed even when the answer is "nothing". */
const describeSet = (chosen) => {
  if (chosen.length === 0) {
    return "nothing to check: no changed path under apps/ or packages/, and no changed spec imports one";
  }
  const how = chosen.consumerScan ? " (consumers by import scan)" : "";
  const specs = chosen.specImports ? ` (${chosen.specImports} file(s) a changed spec imports)` : "";
  return `compiled ${chosen.length} project(s)${how}${specs} - the projects this diff changes and the projects that import them, not every project in the tree: ${chosen.map((project) => project.config).join(", ")}`;
};

/**
 * The name a changed file is imported by, when it has one.
 *
 * `packages/utils/order-status.ts` is imported as `@packages/utils/order-status`, and
 * that is the needle that finds the apps a change to it breaks. A file that is not
 * named in an import - package.json, a tsconfig, an index - returns null and the caller
 * falls back to the package-level scan.
 */
const readIndex = (owner) => {
  try {
    return fs.readFileSync(path.join(ROOT, owner, "index.ts"), "utf8");
  } catch {
    return null;
  }
};

/**
 * Whether the package's own index re-exports this module.
 *
 * Both spellings the tree can use: `from "./x"` and `from "./x.js"`. The second is not in
 * any package index today and the reviewer asked for it anyway, because the failure it
 * would cause is silent - the module narrows again, the set loses the services it should
 * have chosen, and a type error lands in a service the gate did not compile.
 *
 * The reader is injectable so the case can prove both spellings without a .js re-export
 * existing in the tree, which is the only way to test the branch that has no example.
 */
const reExportedByIndex = (owner, module, read = readIndex) => {
  const text = read(owner);
  if (text === null) return false;
  const escaped = module.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `export * from "./x"`, `export { a } from "./x"`, and the bare `from "./x"` an index
  // uses when it imports and re-exports in one line, with or without a .js specifier.
  return new RegExp(`from ["']\\./${escaped}(?:\\.js)?["']`).test(text);
};

const importableName = (file, owner) => {
  const rest = file.slice(owner.length + 1);
  const match = /^(.*?)(?:\.d)?\.(?:ts|tsx|js|jsx|mjs|cjs)$/.exec(rest);
  if (!match) return null;
  if (match[1].endsWith("/index")) return null;
  return match[1];
};

const changedPaths = ({ base, files, git: run = git }) => {
  if (files) {
    const rejected = files.filter((file) => !fs.existsSync(path.join(ROOT, file)));
    if (rejected.length > 0) {
      throw new CannotRun(`--files names ${rejected.length} path(s) that are not on disk: ${rejected.join(", ")}. Nothing was type-checked.`);
    }
    return files;
  }
  const committed = run(["diff", "--name-only", "--diff-filter=d", `${base}...HEAD`]);
  // The working tree as well as the commits: a lane edits a file and runs this before
  // committing it, and that file is in neither the branch diff nor the untracked list.
  const working = run(["diff", "--name-only", "--diff-filter=d", "HEAD"]);
  const untracked = run(["ls-files", "--others", "--exclude-standard"]);
  return [...new Set([...committed, ...working, ...untracked])].sort();
};

/** Errors in a file the branch touched are findings; the rest are counted, never compared. */
const verdict = ({ changed, errors }) => {
  const inScope = new Set(changed);
  const scoped = errors.filter((error) => inScope.has(error.file));
  return { added: scoped, scoped, outside: errors.length - scoped.length };
};

// What this run knows, in one line. Errors in files this branch did not change are counted, never
// compared, and the run exits 0 on them: that debt predates the branch and failing on it would block
// every pull request. What the run may not do is describe itself as clean while it holds errors it
// never looked at - a line that reads as a pass is how a real TS2339 in a changed file's neighbour
// got signed.
//
// The two scripts differ here, deliberately. `typecheck-changed-specs.js` compiles only the changed
// specs and what they import, so a file outside its changed set is a file a changed spec reaches and
// it says so. This script compiles whole projects, so an unchanged file's errors may have nothing to
// do with the change, and telling "imported by a changed file" from "elsewhere in the project" needs
// the program's module graph - its own row, not this one.
const verdictLine = ({ projectCount, outside }) => {
  if (outside > 0) {
    return `no error in a changed file; ${outside} error(s) in files this branch did not change were not compared`;
  }
  return `clean: ${projectCount} project(s) this diff changes or imports from it, no error in a changed file - not the whole tree`;
};

const tscBin = () => {
  try {
    return path.join(path.dirname(require.resolve("typescript/package.json")), "bin", "tsc");
  } catch {
    throw new CannotRun("typescript is not installed, so nothing could be compiled");
  }
};

const generate = () => {
  const cli = path.join(ROOT, "node_modules/prisma/build/index.js");
  if (!fs.existsSync(cli)) {
    throw new CannotRun("node_modules/prisma is not installed, so the generated client these projects need cannot be produced");
  }
  const result = spawnSync(process.execPath, [cli, "generate"], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    throw new CannotRun(`prisma generate failed (exit ${result.status}): ${(result.stderr || result.stdout || "").trim().slice(0, 400)}`);
  }
};

/**
 * One project's compile, with the spawn injectable for the same reason `fullSpecsComparison` takes
 * one: the argv this builds is the property a case has to assert, and a case that reads the source
 * for it is a case a body can defeat while leaving every string in place.
 */
const compile = (config, spawn = spawnSync) => {
  // One read of the step's own heap flag: the argv the child gets and the sentence a killed run
  // raises are the same value, so the message cannot tell the reader to re-run with a number the
  // process that just died was not run with.
  const heap = childHeapFlags();
  const result = spawn(process.execPath, [...heap, tscBin(), "-p", config, "--noEmit", "--listFiles"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (compilerDidNotFinish(result.status)) {
    throw new CannotRun(
      `${config}: the compiler exited ${result.status ?? "null (killed by a signal)"}, which is not a finished run (0 is clean, 2 is errors reported). A heap abort looks exactly like this. Run it alone, with ${heap.join(" ")}.`,
    );
  }
  const errors = parseErrors(output);
  if (result.status === 2 && errors.length === 0) {
    throw new CannotRun(`${config}: the compiler reported errors (exit 2) and printed no error line, so there is nothing to compare.`);
  }
  return { errors, listed: output.replace(/\\/g, "/") };
};

/**
 * Whether the project's program contained its own source.
 *
 * A config that compiles nothing exits 0 and looks exactly like a clean project - the same trap
 * ci.yml asserts against on each of its sixteen steps, and the reason `tsc -p apps/<service>`
 * answers in under a second. Every entry this script compiles carries a `source` path, so the
 * question is answerable for all of them rather than for the sixteen CI happens to name.
 */
const coverageProblem = (project, listed) => {
  if (!project.source) return `${project.name}: the project carries no source path, so this run cannot tell whether it compiled anything`;
  if (!listed.includes(project.source)) {
    return `${project.name}: type-check covered no files - ${project.source} was not in the program, which is what a config with no files does`;
  }
  return null;
};

const parseArgs = (argv) => {
  const options = { base: "origin/master", files: null, scopeOnly: false, specsEvidence: null, evidenceOut: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--base") options.base = argv[(index += 1)];
    else if (flag === "--scope-only") options.scopeOnly = true;
    else if (flag === "--specs-evidence") options.specsEvidence = argv[(index += 1)];
    else if (flag === "--files") options.files = argv[(index += 1)].split(",").map((file) => file.trim()).filter(Boolean);
    else if (flag === "--evidence-out") options.evidenceOut = argv[(index += 1)];
    else throw new CannotRun(`unknown argument ${flag}; see the header for the two it takes`);
  }
  return options;
};

/**
 * The evidence this step writes for the job that reads it.
 *
 * An exit code is not visible in the merge view: exit 3 prints a neutral line into a log nobody
 * opens, and the required `typecheck` check reports success on a run that compiled nothing. So the
 * step writes what it decided, in the shape the changed-specs step already writes for the same
 * reason - a later step reads the file rather than inferring a measurement from a status. `apps`
 * is the projects it compiled; `reason` is one of `measured`, `no-changed-path`,
 * `no-importing-project` or `selector-empty`.
 */
const writeEvidence = (file, { base, head, apps, reason }) => {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ base, head, apps, reason }, null, 2)}\n`);
};

/**
 * The heap cap the whole-tree child is given: the one this process was started with.
 *
 * A hardcoded 2048 here meant the step's own flag reached nothing - the step was raised and the
 * child kept the number that was being killed, which is the same defect as a config entry dropped
 * by an override, one process down. `typecheck-specs.js` already passes its own `execArgv` down to
 * `tsc` for exactly this reason; this is the same rule for the process in between. 2048 stays as
 * the floor so a caller that sets no flag gets the number the docs measure on a 2 GB box.
 */
const childHeapFlags = (execArgv = process.execArgv) => {
  const heap = execArgv.filter((arg) => /^--max-old-space-size=\S+$/.test(arg));
  return heap.length > 0 ? heap : ["--max-old-space-size=2048"];
};

/**
 * The whole-tree comparison, run when the specs config changes.
 *
 * Every other step in this workflow measures a slice: the changed specs, the projects they import,
 * the changed files under apps/. The config decides how every one of those slices is resolved, so a
 * diff that changes it cannot be measured by any of them - which is what this step used to do: it
 * refused with CANNOT RUN because a changed file under tests/ was in nobody's evidence, and a
 * refusal is not a measurement either.
 *
 * So a config change buys the full comparison. It is the expensive one, and CI is the box that can
 * afford it. The child's own output is inherited rather than parsed: `typecheck-specs.js` prints the
 * baseline count and says NO RESULT when its compiler was killed, and a wrapper that summarised it
 * could report a killed run as a clean one - the failure mode this arm exists inside.
 */
const fullSpecsComparison = (spawn = spawnSync) => {
  console.log(
    `the specs config changed (${SPECS_CONFIG}), so this run measures the whole tree: that file decides how every spec resolves, and no slice below can measure it`,
  );
  const result = spawn(process.execPath, [...childHeapFlags(), "scripts/typecheck-specs.js"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (result?.error) {
    console.error(`the full comparison could not start: ${result.error.message}`);
    return 2;
  }
  return typeof result?.status === "number" ? result.status : 2;
};

/**
 * What a scope run returns after a whole-tree comparison.
 *
 * `null` means no comparison was needed, which is a pass. Anything else is the comparison's own
 * answer and is carried out unchanged, including the 2 that means the compiler was killed.
 */
const scopeExit = (configCode) => (configCode !== null && configCode !== 0 ? configCode : 0);

/** Whether this diff changes the file that defines the measurement. */
const needsFullComparison = (changed) => changed.includes(SPECS_CONFIG);

/**
 * What to do when no project was chosen. The two zero cases are different facts and only one of
 * them is a pass: an empty diff is a push to master, where the step has no pull request to check,
 * and a diff with files in it that map to no project is a pull request this step did not check.
 * Returning 0 for the second was the header's own prohibition broken in the same file that wrote
 * it, and three spec-only pull requests went through tonight on that green.
 */
/**
 * Which of the three absences this run is, decided once so a case can pin the mapping rather than a
 * log line.
 *
 * `selector-empty` is the one that reds: the harness asked for a measurement of a set and handed it
 * an empty one, which is a broken invocation and not a diff with nothing to check. The other two
 * are real answers about a real diff - nothing under apps/ or packages/ has any claim over this
 * step, or the specs that changed compile against no project - and both stay green, named.
 */
const absence = (changed, compiled, { filesGiven = true } = {}) => {
  // An empty set means two different things and only the harness can tell them apart: a set the
  // caller named and found empty is a broken invocation, while a diff against the base that came
  // back empty is a real answer about a real tree - a push to master is exactly that, since its
  // base is its own HEAD.
  if (changed.length === 0) return filesGiven ? "selector-empty" : "no-changed-path";
  const specs = changed.filter((file) => compiled.has(file));
  return specs.length === 0 ? "no-changed-path" : "no-importing-project";
};

/**
 * The changed files under `tests/` that no project owns, compiled scoped to themselves.
 *
 * `tests/helpers/*.ts` and the fixtures beside them are imported by specs and compiled by no project:
 * the changed-specs gate compiles the spec files, and the whole-tree run that used to cover the rest
 * cannot finish on a small box (measured: exit 2 after 43 s, 101 findings dropped). So a diff that
 * touched a helper had no measurement at all, and this step said so - correctly - with exit 2, which
 * the `typecheck` job reports as a failure. A gate that refuses to lie is right; a gate that cannot
 * be satisfied by a legitimate diff is unreachable, and this compiles the files instead.
 *
 * The config extends the same pinned `tests/tsconfig.specs.json` the changed-specs gate uses, so the
 * helpers resolve against the paths, libs and ambient types their importers see. `files` and
 * `include` are both overridden and the pinned config's own root files are carried forward, for the
 * reason that gate records: overriding `files` drops the declarations the pinned config had to add.
 * Measured: 2.4 s for two helpers at a 2048 MB heap, and it reds with exit 2 on a real type error -
 * the whole-project compile is what dies at ~994 MB, a scoped one never gets near it.
 */
/**
 * Which generated Prisma client this run compiled against.
 *
 * `node_modules/.prisma/client` is shared and any lane can run `prisma generate` against a different
 * schema, so the same `tsc` command on the same head exits 0 or 2 depending on who ran last: a
 * worktree whose schema holds `admin_recovery_codes` reported it missing because the client present
 * was generated from another schema, and the same cut at an earlier head had exited 0. A local
 * type-check result is only as good as the client that happened to be there, and nothing in the
 * output said which one that was. A scoped compile is more exposed to this than a whole-project one,
 * because there is less else in the run to notice.
 *
 * The digests are printed rather than compared: two lanes checking the same head at different times
 * can now see whether they used the same client, which is the half of the row this step can settle.
 * Generating the client here would settle the other half and costs a `prisma generate` on every run.
 */
const describePrismaClient = () => {
  const digest = (file) => {
    try {
      return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);
    } catch {
      return null;
    }
  };
  const client = path.join(ROOT, "node_modules/.prisma/client/index.d.ts");
  const schema = path.join(ROOT, "prisma/schema.prisma");
  const clientDigest = digest(client);
  const schemaDigest = digest(schema);
  let clientMtime = null;
  try {
    clientMtime = fs.statSync(client).mtime.toISOString();
  } catch {
    clientMtime = null;
  }
  return (
    `prisma client: ${clientDigest ? `node_modules/.prisma/client/index.d.ts sha256:${clientDigest} mtime ${clientMtime}` : "absent"}` +
    ` | prisma/schema.prisma sha256:${schemaDigest ?? "absent"}`
  );
};

const TESTS_CONFIG = "tests/tsconfig.specs.json";
const TESTS_TEMP_CONFIG = "tests/tsconfig.changed-apps-tests.tmp.json";

const compileChangedTests = (files) => {
  const target = path.join(ROOT, TESTS_TEMP_CONFIG);
  let pinned = [];
  try {
    const raw = fs.readFileSync(path.join(ROOT, TESTS_CONFIG), "utf8").replace(/^\s*\/\/.*$/gm, "");
    pinned = (JSON.parse(raw).files || []).map((file) =>
      path
        .relative(path.dirname(target), path.resolve(path.dirname(path.join(ROOT, TESTS_CONFIG)), file))
        .split(path.sep)
        .join("/"),
    );
  } catch (error) {
    throw new CannotRun(`could not read ${TESTS_CONFIG}: ${error.message}`);
  }
  const relative = files.map((file) =>
    path.relative(path.dirname(target), path.join(ROOT, file)).split(path.sep).join("/"),
  );
  try {
    fs.writeFileSync(
      target,
      `${JSON.stringify({ extends: "./tsconfig.specs.json", include: [], files: [...relative, ...pinned] }, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    throw new CannotRun(`could not write ${TESTS_TEMP_CONFIG}: ${error.message}`);
  }
  try {
    return compile(TESTS_TEMP_CONFIG);
  } finally {
    try {
      fs.rmSync(target, { force: true });
    } catch {
      // Nothing to do: the file is overwritten by the next run and ignored by git.
    }
  }
};

const nothingToCheck = (changed, compiled, { configMeasured = false, scopeOnly = false } = {}) => {
  if (changed.length === 0) return 0;
  const specs = changed.filter((file) => compiled.has(file));
  // The config is measured by the full comparison rather than by either slice, so it is not an
  // unaccounted file when that comparison ran. Without the comparison it is exactly the shape this
  // refusal was written for: a changed file under tests/ that nothing looked at.
  // Which changed files this step has a claim over: the jest specs the changed-specs check selects,
  // by the same pattern that check uses, plus the specs config. A path under tests/ that is not one
  // of those - the browser flows in `tests/ui/*.mjs`, a fixture - is a file neither instrument was
  // ever going to compile, and it belongs with docs and scripts in the branch below rather than in
  // this refusal. Reading every path under tests/ as a spec made this arm refuse a diff that touched
  // only the flows, so a required check was unreachable for the cuts that own them.
  // The two test trees whose files are harness scripts run by the browser and E2E suites rather than
  // compiled by tsc. Named here, as a list, rather than inferred from an extension: an exception that
  // a path has to be added to is visible, and a `.mjs` dropped anywhere else under tests/ is still
  // the shape this refusal was written for.
  const HARNESS_TEST_DIRS = ["tests/ui/", "tests/e2e/"];
  const harness = changed.filter(
    (file) => !compiled.has(file) && HARNESS_TEST_DIRS.some((dir) => file.startsWith(dir)),
  );
  if (harness.length > 0) {
    // Said in the output, so the exception is a fact in the log rather than a silent pass.
    console.log(
      `covered by the browser and E2E suites, not by tsc: ${harness.join(", ")} - so a diff that touches only these has nothing for this step to measure`,
    );
  }
  const otherTests = changed.filter((file) => {
    if (file === SPECS_CONFIG) return !configMeasured;
    if (compiled.has(file)) return false;
    if (!file.startsWith("tests/")) return false;
    return !HARNESS_TEST_DIRS.some((dir) => file.startsWith(dir));
  });
  // A test file neither instrument compiles is the one shape that must fail here. This step cannot
  // compile it - no project owns it - and the changed-specs check does not read it either, so a
  // neutral would describe it as accounted for when nothing looked at it at all.
  if (otherTests.length > 0) {
    // The specs config is not a file a scoped compile can measure: it decides how every spec
    // resolves, and a config that lists no files compiles nothing and exits 0, which would read as
    // clean. A change to it is measured by the whole-tree comparison or not at all, so it keeps the
    // refusal while the helpers beside it get compiled.
    if (otherTests.includes(SPECS_CONFIG)) {
      throw new CannotRun(
        `${otherTests.length} changed file(s) under tests/ are not in the evidence the changed-specs step wrote (${otherTests.join(", ")}). Neither this step nor that one type-checks them, so nothing was measured.`,
      );
    }
    // The scope step decides whether the compiler runs at all, so it names the set and stops there:
    // compiling here would make the cheap decision as expensive as the measurement it decides.
    if (scopeOnly) {
      console.log(
        `will compile ${otherTests.length} changed file(s) under tests/ that no project owns, scoped to them: ${otherTests.join(", ")}`,
      );
      // Exit 0, not 3: the workflow reads 3 as "not applicable" and skips the step that would do the
      // compiling. The set is named and the compile step below is the one that measures it.
      return 0;
    } else {
      const { errors } = compileChangedTests(otherTests);
      const result = verdict({ changed, errors });
      if (result.added.length > 0) {
        for (const entry of result.added) console.error(`  NEW_ERROR  ${entry.file}  ${entry.code} ${entry.message}`);
        console.error(
          `${result.added.length} error(s) in ${new Set(result.added.map((entry) => entry.file)).size} changed file(s) under tests/, compiled scoped to those files.`,
        );
        return 1;
      }
      // Measured rather than refused: the files were compiled and none of them reported an error.
      console.log(
        `compiled ${otherTests.length} changed file(s) under tests/ that no project owns, scoped to them: ${otherTests.join(", ")}`,
      );
      return 0;
    }
  }
  // A diff with no spec in it and nothing under apps/ or packages/ is a diff this step never had a
  // claim over: docs, a workflow, a script. Failing on it would put a red on every documentation
  // pull request, and a red nobody can clear is how the one that matters gets read as noise.
  if (specs.length === 0) {
    console.log(
      `nothing to check: ${changed.length} changed file(s), none under apps/ or packages/ and no spec - this step has no claim over them`,
    );
    return 0;
  }
  // Not applicable, and the caller reports it as a skip rather than a pass: the specs changed, the
  // changed-specs step compiled them, and no project owns anything they import. Exit 3 is the one
  // code the workflow turns into a visible neutral; a pass here would be the green this change
  // exists to remove.
  console.log(
    `NOT APPLICABLE: ${changed.length} changed file(s) including ${specs.length} spec(s) the changed-specs check compiles, and none of their imports belongs to a project - nothing here to type-check`,
  );
  return 3;
};

const main = () => {
  const { base, files, scopeOnly, specsEvidence, evidenceOut } = parseArgs(process.argv.slice(2));
  // Said before anything is compiled, so a green and a red can both be read against the client that
  // produced them - the same command on the same head answers differently under a different client.
  console.log(describePrismaClient());
  const head = (() => {
    try {
      return git(["rev-parse", "HEAD"])[0] ?? null;
    } catch {
      return null;
    }
  })();
  // An explicitly empty `--files` is the same fact as a base with nothing changed: the selector
  // named nothing. It is caught here rather than inside `changedPaths` so the evidence is written
  // on this path too - a case drives this one end to end, because a reason chosen at the call site
  // is only proven by a run of the call site.
  if (files !== null && files.length === 0) {
    writeEvidence(evidenceOut, { base, head, apps: [], reason: "selector-empty" });
    throw new CannotRun(
      `--files was given with no paths, so this step was asked to measure nothing against ${base}. An empty selector is a broken invocation, not a diff with nothing to check.`,
    );
  }
  const changed = changedPaths({ base, files });
  // Read before the empty-set branch below, because that branch asks `absence` and `absence` needs
  // it: an empty set is `new Set()`, so the read is cheap and there is nothing to defer.
  const compiled = changed.some((file) => file.startsWith("tests/"))
    ? readSpecsEvidence(specsEvidence, base)
    : new Set();
  // An empty changed set means one of two different things, and only the harness can tell them
  // apart. With `--files` given, the caller named a set and the set was empty: a question with no
  // subject, which reds, because a green there would say the compiler looked at something it was
  // never given. Without `--files`, the set comes from the diff against the base, and an empty one
  // is a real answer about a real tree - a push to master is exactly that, since its base is its
  // own HEAD. That case stays green and is named `no-changed-path`: a gate that reds a run nobody
  // broke is a gate people turn off within a week, which is how the green that matters becomes
  // noise.
  if (changed.length === 0) {
    const reason = absence(changed, compiled, { filesGiven: files !== null });
    writeEvidence(evidenceOut, { base, head, apps: [], reason });
    if (reason === "selector-empty") {
      throw new CannotRun(
        `--files named no changed paths, so this step was asked to measure nothing against ${base}. An empty selector is a broken invocation, not a diff with nothing to check.`,
      );
    }
    console.log(`nothing to check: no changed path against ${base}, so this step has no claim over the diff`);
    // 0, not the config code: a diff with no changed paths has not touched the specs config, so
    // there is no whole-tree comparison to carry out - and `configCode` is not declared yet here.
    return 0;
  }
  // The config first, because it decides what every measurement below means. A non-zero answer here
  // fails the step whatever the slices say: a tree that does not compare against its baseline is not
  // made well by the changed files being clean.
  const configMeasured = needsFullComparison(changed);
  const configCode = configMeasured ? fullSpecsComparison() : null;
  // Read before anything is decided: a diff that touches tests/ and cannot say what the other
  // check compiled is a check that could not run, not a diff with nothing to check.
  const projects = plan();
  const imported = specImportPaths(changed);
  const chosen = addSpecProjects(projectsFor(changed, projects), imported, projects);
  console.log(describeSet(chosen));
  if (chosen.length === 0) {
    // Which of the two allowed absences this is, written down rather than left to the log: a diff
    // with nothing under apps/ or packages/ has no claim over this step, and a spec-only diff
    // compiled a set whose imports belong to no project. Both are named; neither is a pass.
    writeEvidence(evidenceOut, { base, head, apps: [], reason: absence(changed, compiled) });
    const code = nothingToCheck(changed, compiled, { configMeasured, scopeOnly });
    return configCode !== null && configCode !== 0 ? configCode : code;
  }
  // Written before the scope-only return, because the workflow's first call is that one: the file
  // has to say what the selection was on the run that decides whether the compiler runs at all, or
  // the job's reading step would find nothing on every PR that does have work.
  writeEvidence(evidenceOut, { base, head, apps: chosen.map((project) => project.name), reason: "measured" });
  // The workflow runs this once to decide whether the compiling step has anything to do: same
  // selection, no compiler. It still answers for a whole-tree comparison it ran: returning 0 here
  // discarded a killed compiler's exit on the one run that had just measured it, so the step read
  // green over a NO RESULT block it had printed itself.
  if (scopeOnly) return scopeExit(configCode);
  generate();
  const findings = [];
  let outside = 0;
  for (const project of chosen) {
    const { errors, listed } = compile(project.config);
    const uncovered = coverageProblem(project, listed);
    if (uncovered) throw new CannotRun(uncovered);
    const result = verdict({ changed, errors });
    outside += result.outside;
    findings.push(...result.added);
  }
  if (findings.length === 0) {
    console.log(verdictLine({ projectCount: chosen.length, outside }));
    return configCode !== null && configCode !== 0 ? configCode : 0;
  }
  for (const entry of findings) {
    console.error(`  NEW_ERROR  ${entry.file}  ${entry.code} ${entry.message}`);
  }
  console.error(`${findings.length} error(s) in ${new Set(findings.map((entry) => entry.file)).size} changed file(s), across ${chosen.length} project(s).`);
  return 1;
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error instanceof CannotRun ? `CANNOT RUN: ${error.message}` : error?.stack ?? String(error));
    process.exitCode = 2;
  }
}

module.exports = {
  absence,
  compile,
  writeEvidence,
  nothingToCheck,
  needsFullComparison,
  fullSpecsComparison,
  childHeapFlags,
  scopeExit,
  SPECS_CONFIG,
  specImportPaths,
  addSpecProjects,
  changedPaths,
  projectsFor,
  describeSet,
  verdict,
  verdictLine,
  plan,
  ownerOf,
  reExportedByIndex,
  compilerDidNotFinish,
  coverageProblem,
  CannotRun,
};

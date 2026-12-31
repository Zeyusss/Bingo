#!/usr/bin/env node
// The spec type-check, run before the push instead of after it.
//
// The check itself already existed: `scripts/typecheck-changed-specs.js` compiles the specs a
// branch touches and reports TS6133, which is what an unused import is. It was documented as the
// command to run before a push, and three pull request heads in one evening were refused for two
// unused imports each - a fault no reviewer catches by reading, because an unused import is not
// wrong, it is merely unused, and the typecheck job caught it a full cycle later.
//
// So this is the same command, in the one place a lane cannot forget it. It is the hook body
// `scripts/install-pre-push.mjs` writes. It runs four arms: the specs the branch changes, the apps it
// changes, the specs the change reaches, and - only when a changed path can move a type another
// project compiles, which is `packages/`, `prisma/`, `tests/`, or a tsconfig or package manifest at
// any level including under `apps/` - the aggregate `node scripts/typecheck.js`, because that is the
// only one of the four that compiles the tree as a set.
//
// It runs one arm before any of those, and it is not a type-check: the shape half of
// `check-commit-identity.js`. That gate compares every subject in a range against the pull the event
// names, so it cannot run before the pull exists - but the shape can, and a commit whose subject ends
// in no `(#<digits>)` is knowable at commit time. On 22 Dec one was pushed without its number and
// made master's `identity` red, stopping the landing queue; the same hole had already cost a red
// `main` that day. Shape only: whether the number names the right pull stays the post-push gate's.
//
// Exit 1 blocks the push and names the file and the code. Exit 2 - the check could not run: no
// origin/master to compare against, no node_modules, prisma generate failed, the compiler did not
// finish - prints what happened and lets the push through. A hook that blocks on an environment
// is a hook people learn to bypass, and a bypassed hook catches nothing.
//
// Which of those two greens an arm produced is read from the evidence the gate writes, never from
// the sentence it prints. It was read from the sentence until 24 December: `/NOTHING TO CHECK/i`
// on the spec gate's output, `/nothing to check/i` on the app gate's, which made the two greens
// one substring of prose apart and turned any rewording of either into a skip reported as a pass.
// `scripts/lib/pre-push-arms.js` is the classification, the gates write the record it reads, and
// an arm whose record it cannot classify is a refusal here rather than a pass.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { filesAddingARoute } = require("./lib/route-registration-diff.js");
const { classifyArm, readRecord, summarise, UNRESOLVED_HEAD } = require("./lib/pre-push-arms.js");

const say = (line) => process.stderr.write(`pre-push: ${line}\n`);

const git = (...args) =>
  spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

// The commit-subject shape, first because it is the cheapest and the only arm a lane can still fix
// without a new push.
//
// `--allow-missing-pull` is the point: a push happens before the pull exists, so the number cannot be
// in the subject yet, and a hook that demands it refuses every first push - which is how a hook
// becomes `--no-verify`. What is knowable at commit time stays checked here (one reference at most,
// at the end, and no second number); the number itself is refused where it first exists, by
// `check-body-file-list.mjs --pull` against the pull, and by the `identity` job on the range after
// the push. The number in the subject is still the mapping from a landed commit to its pull; it is
// checked one step later, not dropped.
const shape = spawnSync(process.execPath, ["scripts/check-commit-identity-shape.mjs", "--allow-missing-pull"], { encoding: "utf8" });
process.stdout.write(`${shape.stdout ?? ""}${shape.stderr ?? ""}`);
if (shape.status === 1) {
  say("a commit subject in this push is not the shape a landed commit needs, and a push is the wrong place to find that out.");
  process.exit(1);
}
if (shape.status !== 0) {
  // Exit 2 is the check saying it could not look - no origin/master, no commits in the range. That
  // is not a finding, and a hook that blocks on its own environment is a hook people bypass.
  say("the commit-subject shape could not be checked, so the push continues without it");
}

const mergeBase = git("merge-base", "origin/master", "HEAD");
if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) {
  say("no origin/master to compare against, so the spec type-check did not run - fetch it and push again");
  process.exit(0);
}
const base = mergeBase.stdout.trim();
const headRev = git("rev-parse", "HEAD");
// The sentinel rather than `null` when the read fails: a falsy head made the classifier skip its head
// comparison and report the arm `checked` over a record that may have been for another commit (row
// 4335). The base above is already required of this file - it exits when `merge-base` fails - so the
// head was the one field this caller could still be silent about. See `UNRESOLVED_HEAD` in
// `scripts/lib/pre-push-arms.js` for why the caller passes a value rather than refusing the push.
const head = headRev.status === 0 && headRev.stdout.trim() ? headRev.stdout.trim() : UNRESOLVED_HEAD;

// The admin write canary, met before the push.
//
// `tests/unit/admin-write-limiter.spec.ts` pins the number of real admin writes, so a cut that adds
// an admin route reds it without touching the spec - and nothing in a type-check, a lint or a run of
// the files the branch touched can see that. Its own comment calls the count a canary, so the red is
// a reminder to look rather than a defect, which is exactly the red a lane should meet locally.
//
// Asked of the diff rather than run on every push: the spec scans every route file, and a push that
// adds no route cannot change its answer.
const routeDiff = git("diff", "-U0", `${base}..HEAD`);
if (routeDiff.status === 0) {
  const routeFiles = filesAddingARoute(routeDiff.stdout);
  if (routeFiles.length > 0) {
    say(`this push adds a route registration in ${routeFiles.join(", ")}, so the admin write canary runs before it goes anywhere.`);
    // The repo's own binary rather than a resolved package path: jest's exports map refuses
    // `require.resolve("jest/bin/jest.js")`, and a hook that throws on its own lookup blocks every
    // push for a reason that is not the diff's. A missing binary is "did not run", not a refusal.
    const jestBin = join(process.cwd(), "node_modules", ".bin", "jest");
    const canary = existsSync(jestBin)
      ? spawnSync(jestBin, ["--config", "jest.unit.config.js", "--runInBand", "tests/unit/admin-write-limiter.spec.ts"], { encoding: "utf8" })
      : { status: null, stdout: "", stderr: "" };
    const canaryOut = `${canary.stdout ?? ""}${canary.stderr ?? ""}`;
    process.stdout.write(canaryOut);
    if (canary.status === 1) {
      say("the admin write canary is red: the number of real admin writes moved with this diff. It is a canary rather than a defect - read what it counts, then move the number in the spec with the route you added.");
      say("Nothing was pushed. `git push --no-verify` skips this once, and the unit job will refuse it there instead.");
      process.exit(1);
    }
    if (canary.status !== 0) {
      say(`the admin write canary did not run (exit ${canary.status ?? "none"}), so this push is going out unchecked by it`);
    }
  }
} else {
  say(`the diff against ${base.slice(0, 8)} could not be read (exit ${routeDiff.status ?? "none"}), so the admin write canary did not run`);
}

// The apps arm below asks the changed-specs step what it actually compiled, and refuses when
// nothing says. That contract has a second consumer now, and it is this hook: without the file the
// apps arm exits 2 on every push and the local chain loses the half that caught two unused imports
// in a page rather than a spec. So the path is made here, handed to both arms, and never defaulted -
// a run whose evidence did not get written leaves the file absent, and the apps arm refuses with
// "no evidence at" rather than reading the absence as "nothing to check".
const evidence = join(mkdtempSync(join(tmpdir(), "pre-push-specs-")), "specs-compiled.json");

const run = spawnSync(
  process.execPath,
  ["--max-old-space-size=2048", "scripts/typecheck-changed-specs.js", "--base", base, "--evidence-out", evidence],
  { encoding: "utf8" },
);

// Both greens exit 0, so the code alone cannot tell them apart either - the answer is in the record
// the gate wrote at `evidence`, which names what it compiled. The line it printed is output for a
// reader, not a result for this file: a gate that says "nothing to check" in a new sentence is
// still a skip, and a gate that says "checked" while its record lists no file is still a skip.
process.stdout.write(`${run.stdout ?? ""}${run.stderr ?? ""}`);
const specArm = classifyArm({ gate: "specs", status: run.status, record: readRecord(evidence), base, head });
if (run.status === 1) {
  say("the specs this branch changes do not type-check, and a push is the wrong place to find that out.");
  say("Each NEW_ERROR above is named with its file and code; TS6133 is an import nothing uses, so delete it or use it.");
  say("Nothing was pushed. `git push --no-verify` skips this once, and the typecheck job will refuse it there instead.");
  process.exit(1);
}
if (run.status !== 0) {
  say(`the spec type-check did not run (exit ${run.status ?? "none"}), so this push is going out unchecked by it`);
  process.exit(0);
}

// The apps, not only the specs. An unused import in a spec is caught above; the same import in the
// page that spec drives was not caught by anything before CI, and it cost two review cycles on
// 21 December (`dashboard/refunds/page.tsx`, `RefundsTable.tsx`). `typecheck-changed-apps.js` is the
// gate that compiles the projects a branch touches, and it was documented as a command to run rather
// than wired anywhere - the same shape this hook was written to close for the specs.
// Its own record, at its own path: the spec gate's file is handed to it as `--specs-evidence`, and a
// second write to that path would let one arm answer with the other's evidence.
const appsEvidence = join(mkdtempSync(join(tmpdir(), "pre-push-apps-")), "apps-compiled.json");
const apps = spawnSync(
  process.execPath,
  [
    "--max-old-space-size=2048",
    "scripts/typecheck-changed-apps.js",
    "--base",
    base,
    "--specs-evidence",
    evidence,
    "--evidence-out",
    appsEvidence,
  ],
  { encoding: "utf8" },
);

process.stdout.write(`${apps.stdout ?? ""}${apps.stderr ?? ""}`);
const appArm = classifyArm({ gate: "apps", status: apps.status, record: readRecord(appsEvidence), base, head });
if (apps.status === 1) {
  say("the app files this branch changes do not type-check, and a push is the wrong place to find that out.");
  say("Each NEW_ERROR above is named with its file and code; TS6133 is an import nothing uses, so delete it or use it.");
  say("Nothing was pushed. `git push --no-verify` skips this once, and the typecheck job will refuse it there instead.");
  process.exit(1);
}
if (apps.status === 3) {
  // The gate's third answer: the files this branch changed belong to no project, and it has printed
  // why. That is a skip and not a pass - the line below says which, because "no changed path under
  // apps/ or packages/" is a different fact from "a changed path no project owns", and the two were
  // about to print the same sentence.
  say("the app type-check is not applicable here: no project owns the files this branch changed, and the gate said so above - a skip, not a pass");
} else if (apps.status !== 0) {
  // An environment that cannot compile - no generated client, no heap, no evidence - must not block
  // a push. The check says which; CI still runs the full typecheck and will refuse it there.
  say(`the app type-check did not run (exit ${apps.status ?? "none"}), so this push is going out unchecked by it`);
}
// The affected set, compiled: the specs a change reaches, not only the specs it edits.
//
// `typecheck-changed-specs.js` compiles the changed specs, so a spec that constructs a changed
// type but is not itself edited is never compiled - and that shape passes jest (transpile-only),
// passes the changed-specs arm, and reds only on the whole-tree baseline run, which cannot finish
// on a 2 GB box (measured: exit 2 after 43s, 101 findings dropped). So the third arm compiles the
// set `select-affected-specs.js` already names, which is the same set the lane runs.
//
// Cost, measured on a 1-CPU box: 45 specs 24s, 150 specs 31s, 300 37s, 600 46s, and the whole-tree
// baseline instrument OOMs. The cap below keeps a hub change from turning a push into a wait; when
// it binds, the arm says so and prints the size it compiled, so a capped run cannot read as a
// complete one.
const AFFECTED_CAP = 600;
// The closure arm only. The selector's union includes a by-name arm that is a fixed baseline of
// the tree - 295 specs for any diff, including one with no source in it - and compiling that on
// every push is waste that buys nothing: it is a guess about words in a filename, and its purpose
// is to decide what to RUN, not what to compile. What this arm needs is the specs a changed module
// structurally reaches, which the selector reports as `closure(n)` or `changed`.
const selected = spawnSync(
  process.execPath,
  ["scripts/select-affected-specs.js", "--base", base, "--json"],
  { encoding: "utf8" },
);
if (selected.status === 0) {
  let parsed = [];
  try {
    parsed = JSON.parse(String(selected.stdout ?? "")).specs ?? [];
  } catch (error) {
    say(`the affected set could not be read (${error.message}), so this push is going out unchecked by it`);
  }
  // Direct importers only: `closure(1)`, plus the specs this branch edits. The full closure costs
  // 110 seconds end to end on a hub change and the one-hop closure 75, both past what a push should
  // cost; the direct set is 16-20 seconds and it reds on the defect this arm exists for, because a
  // spec that constructs a changed type imports it. The blind spot is stated where the arm reports,
  // and `--max-hops` on the selector is the opt-in for a lane that has time.
  const specs = parsed
    .filter((entry) => (entry.reasons ?? []).some((reason) => reason === "changed" || String(reason).startsWith("closure(1)")))
    .map((entry) => entry.file);
  if (specs.length === 0) {
    say("the affected-spec type-check had nothing to check: the selector named no spec for this diff.");
  } else {
    const capped = specs.slice(0, AFFECTED_CAP);
    if (specs.length > AFFECTED_CAP) {
      say(`the affected-spec type-check compiled ${capped.length} of ${specs.length} specs: the cap is ${AFFECTED_CAP}, so this is not the whole set.`);
    }
    const affectedStartedAt = Date.now();
    const affected = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=2048",
        "scripts/typecheck-changed-specs.js",
        "--files",
        capped.join(","),
        "--touched",
        base,
      ],
      { encoding: "utf8" },
    );
    const affectedOut = `${affected.stdout ?? ""}${affected.stderr ?? ""}`;
    process.stdout.write(affectedOut);
    // The cost goes beside the blind spot, so a lane reading a green knows both what it paid and
    // what it did not get: a minute per push on the common case is how --no-verify becomes a habit.
    const seconds = Math.round((Date.now() - affectedStartedAt) / 1000);
    say(`the affected-spec type-check compiled ${capped.length} spec(s) in ${seconds}s: the ones that import a module this branch changes, and the ones it edits. A spec that reaches a changed module through a re-export is not in this set.`);
    if (affected.status === 1) {
      say("a spec this branch reaches does not type-check against the types this branch changes, and a push is the wrong place to find that out.");
      say("Each NEW_ERROR above is named with its file and code. The set compiled is the selector's; the count is printed above it.");
      say("Nothing was pushed. `git push --no-verify` skips this once, and the typecheck job will refuse it there instead.");
      process.exit(1);
    }
    if (affected.status !== 0) {
      say(`the affected-spec type-check did not run (exit ${affected.status ?? "none"}), so this push is going out unchecked by it`);
    }
  }
} else {
  say(`the affected set could not be selected (exit ${selected.status ?? "none"}), so this push is going out unchecked by it`);
}

// The aggregate, and only when a shared package moved.
//
// The three arms above compile the projects a diff touches. None of them compiles the tree, so a
// shared type written from one caller's shape - `OrderTotalLabelRow` typed from the admin payload
// while the seller's row carries a `Date` - passes all three and reds CI's `typecheck` job, which
// compiles all seventeen projects in three inline steps. That was four days of a row
// (todo-01MA57R4G8YS1DMGDFMVMJK4TN): the lane could not see it until after the push.
//
// Gated rather than run on every push, because an app-only diff cannot create it: the defect is a
// change under packages/ compiled by a caller that packages/ itself does not compile. The cost is
// paid where the defect can come from, and an app-only push keeps the fast path.
//
// The list is what can move a type another project compiles, and nothing else: `packages/` (where a
// shared type lives), `prisma/` (the generated client every service compiles against), `tests/` (the
// spec tree, which no app project includes), and the config that decides what compiles -
// `tsconfig*.json`, `package.json` and `package-lock.json` at any level. A docs or scripts change
// cannot move a type, and the first draft of this arm charged them 75s for it.
const SHARED_PREFIXES = ["packages/", "prisma/", "tests/"];
const COMPILE_CONFIG = /(^|\/)(tsconfig[^/]*\.json|package\.json|package-lock\.json)$/;
const movesAType = (path) => SHARED_PREFIXES.some((prefix) => path.startsWith(prefix)) || COMPILE_CONFIG.test(path);
let aggregateState = "not run (no changed path that decides what compiles)";
// No `--diff-filter=d` on this listing, and that is deliberate: every other listing this hook's
// gates run drops deletions because a deleted file cannot be compiled - see
// scripts/typecheck-changed-specs.js:99,105,122 - but this one decides whether the tree changed
// shape, and deleting a shared type is the largest way a diff can move one. With the filter, a push
// whose only shared-path change was a deletion reached the predicate as a diff with nothing shared
// in it, and the arm declined in silence.
const touched = git("diff", "--name-only", base, "HEAD");
const deleted = git("diff", "--name-only", "--diff-filter=D", base, "HEAD");
if (touched.status !== 0) {
  say(`the changed paths could not be listed (exit ${touched.status ?? "none"}), so the aggregate type-check did not run`);
  aggregateState = "could not list the changed paths";
} else {
  const paths = String(touched.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const deletedCount = deleted.status === 0 ? String(deleted.stdout ?? "").split("\n").filter(Boolean).length : 0;
  const deletedNote = deletedCount > 0 ? `, ${deletedCount} of them deleted` : "";
  const shared = paths.filter(movesAType);
  if (shared.length === 0) {
    say(`the aggregate type-check did not run: none of the ${paths.length} changed path(s)${deletedNote} is under packages/, prisma/ or tests/, or decides what compiles, and a diff like that cannot move a type another project compiles`);
  } else {
    const aggregateStartedAt = Date.now();
    const aggregate = spawnSync(process.execPath, ["scripts/typecheck.js"], { encoding: "utf8" });
    process.stdout.write(`${aggregate.stdout ?? ""}${aggregate.stderr ?? ""}`);
    const seconds = Math.round((Date.now() - aggregateStartedAt) / 1000);
    // Cost beside the blind spot, as the arms above do: the aggregate compiles the seventeen
    // projects CI's type-check job compiles, and it does not compile tests/unit, so a spec-only
    // error is not in this set.
    say(`the aggregate type-check compiled the 17 projects the gate covers in ${seconds}s: every service, the three UI apps and the three package projects. It does not compile tests/unit.`);
    aggregateState = `checked, no error (${seconds}s, ${shared.length} changed path(s) that decide what compiles${deletedCount > 0 ? `, ${deletedCount} deleted` : ""})`;
    if (aggregate.status === 1) {
      say("the tree does not type-check as a set, and a push is the wrong place to find that out.");
      say("Each failing project is named above; the error is often in a project this diff does not change, which is what the per-app arms cannot see.");
      say("Nothing was pushed. `git push --no-verify` skips this once, and the typecheck job will refuse it there instead.");
      process.exit(1);
    }
    if (aggregate.status !== 0) {
      say(`the aggregate type-check did not run (exit ${aggregate.status ?? "none"}), so this push is going out unchecked by it`);
      aggregateState = `did not run (exit ${aggregate.status ?? "none"})`;
    }
  }
}

// An arm whose record this file cannot classify is a refusal, not a skip. It may have checked
// nothing, and it may have checked everything - the point is that nothing here can tell, so the
// push does not go out carrying a green that was never earned. Refused before the closing line, so
// no summary is printed that a reader could mistake for one.
const unclassified = [
  ["specs", specArm],
  ["apps", appArm],
].filter(([, arm]) => arm.state === "unclassified");
if (unclassified.length > 0) {
  for (const [gate, arm] of unclassified) {
    say(`the ${gate} arm's result is not one this hook can read: ${arm.why}.`);
  }
  say("Nothing was pushed. That is a refusal rather than a skip: an arm whose result cannot be classified may have checked nothing, and reading it as clean is the defect this hook exists to close.");
  say("The answer it gave has to be taught to scripts/lib/pre-push-arms.js before a push can report it as either. `git push --no-verify` skips this once, and the typecheck job will refuse it there instead.");
  process.exit(1);
}

// One line per arm, and it names which arms actually looked - from each gate's record, so the line
// says what the gate measured rather than what it said.
say(`pre-push type-check against ${base}: specs ${summarise(specArm)}; apps ${summarise(appArm)}; aggregate ${aggregateState}.`);
process.exit(0);

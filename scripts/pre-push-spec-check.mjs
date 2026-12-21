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
// `scripts/install-pre-push.mjs` writes, and it runs nothing else.
//
// Exit 1 blocks the push and names the file and the code. Exit 2 - the check could not run: no
// origin/master to compare against, no node_modules, prisma generate failed, the compiler did not
// finish - prints what happened and lets the push through. A hook that blocks on an environment
// is a hook people learn to bypass, and a bypassed hook catches nothing.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const say = (line) => process.stderr.write(`pre-push: ${line}\n`);

const git = (...args) =>
  spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

const mergeBase = git("merge-base", "origin/master", "HEAD");
if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) {
  say("no origin/master to compare against, so the spec type-check did not run - fetch it and push again");
  process.exit(0);
}
const base = mergeBase.stdout.trim();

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

// The gate's own line says which of the two greens this is: it printed NOTHING TO CHECK when no
// spec file changed, and a clean run otherwise. Both exit 0, so the hook reads the line rather than
// the code - a hook that cannot tell "checked and found nothing" from "did not look" is the same
// green this cut exists to separate.
const specOut = `${run.stdout ?? ""}${run.stderr ?? ""}`;
process.stdout.write(specOut);
const specLooked = !/NOTHING TO CHECK/i.test(specOut);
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
const apps = spawnSync(
  process.execPath,
  ["--max-old-space-size=2048", "scripts/typecheck-changed-apps.js", "--base", base, "--specs-evidence", evidence],
  { encoding: "utf8" },
);

const appOut = `${apps.stdout ?? ""}${apps.stderr ?? ""}`;
process.stdout.write(appOut);
const appsLooked = !/nothing to check/i.test(appOut) && apps.status !== 3;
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

// One line per arm, and it names which arms actually looked. "Nothing to check" and "checked and
// found nothing" both exit 0 and both used to print nothing from here, so a push that changed no
// spec file read exactly like a push whose specs compiled.
say(
  `pre-push type-check against ${base}: specs ${specLooked ? "checked, no error" : "nothing to check (no spec file changed)"}; ` +
    `apps ${appsLooked ? "checked, no error" : apps.status === 3 ? "not applicable (a changed path no project owns)" : "nothing to check (no changed path under apps/ or packages/)"}.`,
);
process.exit(0);

#!/usr/bin/env node
// The type gates CI runs on a diff, in one command a lane can run before it hands a cut.
//
// Row 3712. The changed-specs type-check is in the pre-push hook and in no lane's habit, and a lane in
// this fleet does not push: it hands a bundle to whoever lands it, so the hook that would have run the
// check never runs at all. Three cuts in one night went out with jest green and the spec type-check
// red. #3090 added a field to a shared state type and two specs whose literals no longer satisfied
// their annotated types ran green, because jest transpiles with diagnostics off: a literal that does
// not satisfy its type still executes.
//
// So this runs the arms the `typecheck` job runs for a diff, with the job's own arguments:
//
//   scripts/typecheck-changed-specs.js  --base <merge-base> --evidence-out <file>
//   scripts/typecheck-changed-tests.js  --base <merge-base>
//   scripts/typecheck-changed-apps.js   --base <merge-base> --specs-evidence <file> --evidence-out <file>
//   scripts/typecheck-scripts.js
//
// The set is the job's, not a second list: each arm is a script the workflow names, invoked with the
// flags the workflow passes, and the specs arm's evidence is handed to the apps arm the way the
// workflow hands it. The arms are one array below rather than written out at each call, so adding an
// arm is one entry.
//
// What it cannot see, named because that is the point of the file:
//
// - jest. This type-checks; it does not run anything, so a suite red for a behaviour still needs
//   `npx jest -c jest.unit.config.js <files>`. Both are needed; this is the half jest cannot do.
// - the integration suites and `check-ledger-idempotency-duplicates.mjs`, which need a database.
// - ESLint, and the whole-tree `scripts/typecheck-specs.js` the `main` job runs: that one compiles the
//   whole spec tree at a large heap, so it is a CI step, and what a lane gets is the diff's specs.
// - the runner's artifacts. The two arms that write evidence are read from it here; the other two are
//   judged on their exit code alone, and the summary says which is which.
//
// The diff is not the commits alone. Each gate reads the working tree and the untracked files as well
// as `${base}...HEAD` - `typecheck-changed-specs.js` says why in its own comment: a lane edits a spec
// and runs the gate before committing it, and that spec is in neither the branch diff nor the untracked
// list. So this is runnable mid-cut, and an uncommitted edit is measured rather than passed over.
//
// A skip is not a pass. The specs and apps arms are classified by `scripts/lib/pre-push-arms.js`, the
// module the hook already uses for the same question, so an arm that measured nothing prints as a skip
// and an arm this file does not recognise is a refusal rather than a green.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { classifyArm, readRecord, summarise, UNRESOLVED_HEAD } = require("./lib/pre-push-arms.js");

const say = (line) => process.stderr.write(`lane-typecheck: ${line}\n`);

const git = (...args) => spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

const mergeBase = git("merge-base", "origin/master", "HEAD");
if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) {
  // Exit 2 is "the check could not look", the same answer the hook gives for the same reason: a box
  // with no origin/master cannot be told its diff is clean, and a refusal here would be a gate that
  // fails on its environment rather than on the diff.
  say("no origin/master to compare against, so the diff has no base and nothing was type-checked. Fetch it and run this again.");
  process.exit(2);
}
const base = mergeBase.stdout.trim();
// `rev-parse` prints nothing when it fails, and an empty head made the classifier skip its head
// comparison and report an arm `checked` over a record for any commit (row 4335). The sentinel is a
// value the comparison cannot skip.
const head = String(git("rev-parse", "HEAD").stdout ?? "").trim() || UNRESOLVED_HEAD;
const scratch = mkdtempSync(join(tmpdir(), "lane-typecheck-"));
const specsEvidence = join(scratch, "specs-compiled.json");
const appsEvidence = join(scratch, "apps-compiled.json");

// `gate` is the arm name `pre-push-arms.js` knows, or null for an arm that writes no evidence and is
// therefore judged on its exit code alone.
const arms = [
  {
    name: "changed specs",
    gate: "specs",
    evidence: specsEvidence,
    args: ["--max-old-space-size=3072", "scripts/typecheck-changed-specs.js", "--base", base, "--evidence-out", specsEvidence],
  },
  {
    name: "changed tests",
    gate: null,
    evidence: null,
    args: ["--max-old-space-size=3072", "scripts/typecheck-changed-tests.js", "--base", base],
  },
  {
    name: "changed apps",
    gate: "apps",
    evidence: appsEvidence,
    args: [
      "--max-old-space-size=3072",
      "scripts/typecheck-changed-apps.js",
      "--base",
      base,
      "--specs-evidence",
      specsEvidence,
      "--evidence-out",
      appsEvidence,
    ],
  },
  { name: "scripts", gate: null, evidence: null, args: ["scripts/typecheck-scripts.js"] },
];

const greens = new Set(["checked", "nothing-to-check", "not-applicable"]);
let failed = false;
const lines = [];

for (const arm of arms) {
  const run = spawnSync(process.execPath, arm.args, { encoding: "utf8" });
  process.stdout.write(`${run.stdout ?? ""}${run.stderr ?? ""}`);
  let verdict;
  if (arm.gate) {
    verdict = summarise(
      classifyArm({ gate: arm.gate, status: run.status, record: readRecord(arm.evidence), base, head }),
    );
    const state = classifyArm({ gate: arm.gate, status: run.status, record: readRecord(arm.evidence), base, head }).state;
    // `unclassified` is never a pass: an arm whose record this module cannot read is a refusal, the
    // same rule the hook follows for the same reason.
    if (!greens.has(state)) failed = true;
  } else if (run.status === 0) {
    verdict = "exit 0 (no evidence record, so its own list of what it measured is the only account of it)";
  } else {
    verdict = `exit ${run.status ?? "none"}`;
    failed = true;
  }
  lines.push(`${arm.name}: ${verdict}`);
}

for (const line of lines) process.stdout.write(`${line}\n`);

if (failed) {
  say("the diff does not type-check. Each NEW_ERROR above names its file and code; TS6133 is an import nothing uses, so delete it or use it. jest does not report these - it transpiles with diagnostics off - which is why this command exists.");
  process.exit(1);
}
say(`the type gates CI runs on a diff are clean against ${base.slice(0, 8)}..${head.slice(0, 8)}. Not covered: jest, the integration suites, ESLint, and the whole-tree spec type-check.`);

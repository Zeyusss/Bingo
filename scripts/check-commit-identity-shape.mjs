#!/usr/bin/env node
// The shape half of `check-commit-identity.js`, early enough to stop a push.
//
// `check-commit-identity.js` compares every subject in a range against the pull the event names, so
// it cannot run before the pull exists. Its shape half can: a subject either ends in `(#<digits>)`
// or it does not, and a lane knows that at commit time. This is that half, and only that half - the
// number is not checked against anything here, and a subject that names the wrong pull passes this
// gate and is refused by the post-push one.
//
// Why it is worth a hook: on 22 Dec a commit pushed without its number made master's `identity` red
// and stopped the landing queue, and the same hole had already cost a red `main` earlier the same
// day. Both were caught after the push, by the gate that needed the pull number to exist.
//
// Usage:
//   node scripts/check-commit-identity-shape.mjs                 # origin/master..HEAD
//   node scripts/check-commit-identity-shape.mjs <range>         # any git revision range
//
// Exit 0 when every subject in the range has the shape, 1 when one does not, 2 when the range could
// not be read. A caller that treats 2 as "could not check" rather than "clean" is the caller this is
// written for; `scripts/pre-push-spec-check.mjs` is that caller.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { subjectShapeProblems } = require("./lib/commit-subject-shape.js");

const say = (line, stream = process.stderr) => stream.write(`check-commit-identity-shape: ${line}\n`);

const argv = process.argv.slice(2);
// Pre-push cannot know the pull number - the pull does not exist yet - so the hook asks for the shape
// without it. Everything else the rule checks stays checked, and the number is refused by
// check-body-file-list.mjs against the pull, and by the `identity` job on the range after the push.
const allowMissingPull = argv.includes("--allow-missing-pull");
const range = argv.find((arg) => !arg.startsWith("--")) || "origin/master..HEAD";
const git = (...args) => spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const log = git("log", "--no-merges", "--format=%H%x1f%s", range);
if (log.status !== 0) {
  say(`the range ${range} could not be read, so nothing was checked: ${(log.stderr || "").trim()}`);
  process.exit(2);
}

const commits = log.stdout
  .split("\n")
  .filter(Boolean)
  .map((line) => {
    const [sha, subject] = line.split("\x1f");
    return { sha, subject };
  });

if (commits.length === 0) {
  // A range with nothing in it has not established that anything is clean, and it is not a finding
  // either: the caller decides, so this says so rather than reporting a pass.
  say(`the range ${range} holds no commits`);
  process.exit(2);
}

const findings = commits.flatMap((commit) =>
  subjectShapeProblems(commit.subject, { requirePullReference: !allowMissingPull }).map((problem) => ({ commit, problem })),
);
if (findings.length > 0) {
  for (const { commit, problem } of findings) {
    say(`${commit.sha.slice(0, 8)} ${problem}`);
  }
  say(`refused: ${findings.length} subject(s) in ${range} do not have the shape a landed commit needs.`);
  say("this is the shape, not the truth: the number is checked against the pull by check-commit-identity.js after the push.");
  process.exit(1);
}

say(
  allowMissingPull
    ? `${commits.length} subject(s) in ${range} have the shape a landed commit needs; the (#<pr number>) is added at the pull and checked there by check-body-file-list.mjs --pull, and on the range by the identity job after the push.`
    : `${commits.length} subject(s) in ${range} end in (#<digits>). Shape only - the number itself is the post-push gate's.`,
  process.stdout,
);
process.exit(0);

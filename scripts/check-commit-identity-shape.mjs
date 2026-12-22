#!/usr/bin/env node
// The shape half of `check-commit-identity.js`, early enough to stop a push.
//
// `check-commit-identity.js` compares every subject in a range against the pull the event names, so
// it cannot run before the pull exists. Its shape half can: a subject either carries one reference
// at the end or it does not, and a lane knows that at commit time. This is that half, and only that
// half - the number is not checked against anything here, and a subject that names the wrong pull
// passes this gate and is refused by the post-push one.
//
// A subject with no reference at all is not refused here. The number is GitHub's, assigned when the
// pull is opened, so a cut written before its pull cannot carry it: demanding it before the push is
// what made every cut forecast a number, and a forecast is either a red `identity` run or an amend.
// The reference is still required where it is knowable - the landing range in
// `check-commit-identity.js` - and this gate still refuses the two shapes that are wrong whatever
// the number is.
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

const range = process.argv[2] || "origin/master..HEAD";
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
  subjectShapeProblems(commit.subject, { requireReference: false }).map((problem) => ({ commit, problem })),
);
const withoutReference = commits.filter((commit) => !/\(#\d+\)/.test(String(commit.subject ?? "").split("\n")[0]));
if (findings.length > 0) {
  for (const { commit, problem } of findings) {
    say(`${commit.sha.slice(0, 8)} ${problem}`);
  }
  say(`refused: ${findings.length} subject(s) in ${range} do not name their pull in the shape (#<digits>) at the end.`);
  say("this is the shape, not the truth: the number is checked against the pull by check-commit-identity.js after the push.");
  process.exit(1);
}

say(`${commits.length} subject(s) in ${range} carry at most one reference, at the end. Shape only - the number itself is the post-push gate's.`, process.stdout);
if (withoutReference.length > 0) {
  // Said rather than passed over: a green that does not mention the missing number reads as the
  // whole rule satisfied, and the rule is not satisfied until the landing carries it.
  say(
    `${withoutReference.length} of ${commits.length} subject(s) carry no (#<pr number>) yet: the number is ` +
      "assigned when the pull is opened, so it cannot be written before that. The landing range requires it, " +
      "and a subject that names a pull must name it at the end - add the number when you know it, do not forecast one.",
    process.stdout,
  );
}
process.exit(0);

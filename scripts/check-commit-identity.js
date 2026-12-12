#!/usr/bin/env node
/**
 * Refuse a commit that is not the user's.
 *
 * Every commit pushed to this repository carries Zeyad Ali as both author and
 * committer, and a subject that ends in (#<pr number>) so GitHub links it to its
 * pull request. A carrier commit cut on another machine can arrive with that
 * machine's git identity, and a merge made through the GitHub API is stamped with
 * GitHub as committer. Both have happened here. This reads the commits back and
 * refuses before they are pushed.
 *
 * Usage:
 *   node scripts/check-commit-identity.js              # origin/master..HEAD
 *   node scripts/check-commit-identity.js <range>      # any git revision range
 *
 * Exit 0 when every commit in the range is clean, 1 otherwise.
 *
 * It refuses; it does not repair. A gate that rewrote the commits would hand the lane a different
 * sha than the one it just certified, inside the step whose whole job is to certify the sha being
 * pushed. So the refusal prints the one command that sets both fields, and says why the committer is
 * the field that goes wrong: a replay re-creates the commit, the author survives, the committer does
 * not. docs/commit-identity.md carries the same command as a step in the replay.
 */

const { execFileSync } = require("node:child_process");

// Two spaces between the names, exactly as the account carries them.
const NAME = "Zeyad  Ali";
const EMAIL = "dght839@gmail.com";
const PR_NUMBER = /\(#\d+\)$/;
const TRAILER = /^co-authored-by:/im;
// Attribution only. A message may explain the tool by name - that is history worth
// keeping - but it may not attribute the commit to it. So the name is refused in the
// subject and in a trailer-shaped line, not in ordinary prose.
const TOOL_NAME = /\binstinct\b/i;
const TRAILER_LINE = /^[A-Za-z][A-Za-z-]*:.*$/m;

const range = process.argv[2] || "origin/master..HEAD";

let out;
try {
  out = execFileSync(
    "git",
    ["log", "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s%x1f%B%x1e", range],
    { encoding: "utf8" },
  );
} catch (error) {
  console.error(`check-commit-identity: cannot read the range ${range}: ${error.message.trim()}`);
  process.exit(2);
}

const commits = out
  .split("\x1e")
  .map((chunk) => chunk.trim())
  .filter(Boolean)
  .map((chunk) => {
    const [sha, an, ae, cn, ce, subject, body] = chunk.split("\x1f");
    return { sha, an, ae, cn, ce, subject, body };
  });

if (commits.length === 0) {
  console.log(`check-commit-identity: nothing in ${range}, ok`);
  process.exit(0);
}

const failures = [];
for (const commit of commits) {
  const problems = [];
  if (commit.an !== NAME || commit.ae !== EMAIL) {
    problems.push(`author is "${commit.an} <${commit.ae}>", must be "${NAME} <${EMAIL}>"`);
  }
  if (commit.cn !== NAME || commit.ce !== EMAIL) {
    problems.push(`committer is "${commit.cn} <${commit.ce}>", must be "${NAME} <${EMAIL}>"`);
  }
  if (!PR_NUMBER.test(commit.subject)) {
    problems.push(`subject does not end in (#<pr number>): "${commit.subject}"`);
  }
  if (TRAILER.test(commit.body)) {
    problems.push("body carries a co-authored-by trailer");
  }
  if (TOOL_NAME.test(commit.subject)) {
    problems.push("subject names the tool");
  } else if (
    TOOL_NAME.test(
      commit.body
        .split("\n")
        .filter((line) => TRAILER_LINE.test(line))
        .join("\n"),
    )
  ) {
    problems.push("a trailer line names the tool as an author");
  }
  if (problems.length > 0) failures.push({ sha: commit.sha, subject: commit.subject, problems });
}

if (failures.length > 0) {
  console.error(`check-commit-identity: ${failures.length} of ${commits.length} commit(s) in ${range} refused`);
  for (const failure of failures) {
    console.error(`  ${failure.sha.slice(0, 8)} ${failure.subject}`);
    for (const problem of failure.problems) console.error(`    - ${problem}`);
  }
  console.error(
    "Fix with the four variables on one amend, which sets both fields at once:\n" +
      "  GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \\\n" +
      "  GIT_COMMITTER_NAME='Zeyad  Ali' GIT_COMMITTER_EMAIL=dght839@gmail.com \\\n" +
      "  git commit --amend --reset-author --no-edit\n" +
      "A rebase, a cherry-pick or `git am` re-creates the commit with this machine's config as the committer while the author survives, so a replay is where the committer goes wrong - `--author=` alone does not set it."
  );
  process.exit(1);
}

console.log(`check-commit-identity: ${commits.length} commit(s) in ${range} ok`);
process.exit(0);

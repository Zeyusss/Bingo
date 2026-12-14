#!/usr/bin/env node
/**
 * Refuse a commit that is not the user's.
 *
 * Every commit pushed to this repository carries Zeyad Ali as both author and
 * committer, and a subject that ends in (#<pr number>) so GitHub links it to its
 * pull request. A carrier commit cut on another machine can arrive with that
 * machine's git identity, and a merge made through the GitHub API is stamped with
 * GitHub as committer. Both have happened here. This reads the commits back and
 * refuses them - in CI, on the range a pull request would land and on the range a push
 * landed, and on the machine, before a push.
 *
 * Usage:
 *   node scripts/check-commit-identity.js              # origin/master..HEAD, base refreshed first
 *   node scripts/check-commit-identity.js <range>      # any git revision range
 *   node scripts/check-commit-identity.js --no-fetch   # count against the ref as it stands, and say so
 *   node scripts/check-commit-identity.js --ci         # the range this CI event owns
 *
 * Exit 0 when every commit in the range is clean, 1 otherwise, 2 when the range cannot
 * be read - and, in --ci, 2 as well rather than reading a range that is not the event's, and
 * 2 when the range it resolved is empty: a run that measured nothing has not established that
 * anything is clean.
 *
 * --ci is how the `identity` job in ci.yml reads a range that exists on a runner, and it
 * exists because the default above is wrong in both directions there:
 *
 *   pull_request  a runner checks out the merge ref, so HEAD is a synthetic merge commit
 *                 GitHub stamps `GitHub <noreply@github.com>` as committer. origin/master..HEAD
 *                 would therefore refuse a clean head for a commit that is never going to
 *                 land. The range is the merge base of the base branch and the head, up to
 *                 the head - the commits the pull request adds. The job fetches those two
 *                 refs to the names pr-verdict.yml uses, origin/pr-base and origin/pr-head,
 *                 and both gates then judge the same commits.
 *   push          origin/master..HEAD is empty on a push to master - a fast-forward landing
 *                 moves master to a commit that is already its own tip, and an empty range
 *                 prints "nothing in ... ok" and exits 0. The range is
 *                 github.event.before..after instead, which is exactly what that push added.
 *                 A push that creates merge/pr-<n> has an all-zero before, so the range falls
 *                 back to the merge base with master: the cut's own commits.
 *
 * Neither range is left to a shell expression in the workflow, so the range and the rules
 * stay in one file, and tests/unit/commit-identity-gate.spec.ts measures both.
 *
 * The default range is only as good as the ref behind it, and a remote-tracking ref is a
 * cache. A lane that rebased onto master after a fetch, on a box whose origin/master was last
 * updated days ago, counts everything that landed in between as if it were its own: a
 * one-commit branch read as seventeen, and the reader given a number with nothing to check it
 * against - which is how an independent reviewer came to be briefed to read an eighteen-commit
 * sequence that did not exist. So the base is fetched before it is counted, a ref that moved is
 * reported as moved, and the base's sha and date are printed either way. --no-fetch counts
 * against the ref as it stands and says so, for a box with no network; a fetch that fails does
 * the same rather than refusing, because the count is still worth having with its evidence.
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

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// The commits this CI event owns. Every way it can fail exits 2 and says which ref or
// variable was missing, because a gate that reads a range it did not resolve is the
// defect this mode exists to remove - not a reason to pass.
function ciRange() {
  const event = process.env.GITHUB_EVENT_NAME || "";
  const short = (sha) => sha.slice(0, 8);

  if (event === "pull_request" || event === "pull_request_target") {
    const head = git(["rev-parse", "--verify", "refs/remotes/origin/pr-head^{commit}"]);
    const base = git(["rev-parse", "--verify", "refs/remotes/origin/pr-base^{commit}"]);
    const mergeBase = git(["merge-base", base, head]);
    return {
      range: `${mergeBase}..${head}`,
      why: `pull request: merge base ${short(mergeBase)} of the base ${short(base)} and the head ${short(head)}`,
    };
  }

  if (event === "push") {
    const after = process.env.GITHUB_SHA || git(["rev-parse", "--verify", "HEAD^{commit}"]);
    const before = process.env.GITHUB_EVENT_BEFORE || "";
    if (before && !/^0+$/.test(before)) {
      return { range: `${before}..${after}`, why: `push: what this push added, ${short(before)}..${short(after)}` };
    }
    const master = git(["rev-parse", "--verify", "refs/remotes/origin/master^{commit}"]);
    const mergeBase = git(["merge-base", master, after]);
    return {
      range: `${mergeBase}..${after}`,
      why: `push that created this branch: merge base ${short(mergeBase)} with master ${short(master)}, up to ${short(after)}`,
    };
  }

  console.error(
    `check-commit-identity: --ci does not know the event "${event || "(unset)"}". It reads a pull request's range and a push's range, and refuses to guess at any other - a workflow_dispatch run has no range to check, so a gate there would read nothing and pass.`,
  );
  process.exit(2);
}

// A remote-tracking ref is a cache, so the base a count rests on is refreshed before the
// count and described after it. Both halves matter: a fetch that silently fails would leave
// the same wrong number with no evidence, which is the state this replaced.
const FETCH_TIMEOUT_MS = 20000;

function baseRefOf(range) {
  const left = range.includes("..") ? range.split("..")[0].trim() : "";
  return /^origin\/[^\s.]+$/.test(left) ? left : null;
}

function shaOf(ref) {
  try {
    return git(["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    return null;
  }
}

function describeRef(ref, sha) {
  try {
    return git(["log", "-1", "--format=%cs %s", sha]);
  } catch {
    return "(cannot read that commit)";
  }
}

function refresh(ref) {
  const [remote, ...rest] = ref.split("/");
  try {
    execFileSync("git", ["fetch", "--quiet", "--no-tags", remote, rest.join("/")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FETCH_TIMEOUT_MS,
    });
    return null;
  } catch (error) {
    return String((error && error.message) || error).split("\n")[0].trim();
  }
}

const args = process.argv.slice(2);
const ci = args.includes("--ci");
const noFetch = args.includes("--no-fetch");
let range;
if (ci) {
  try {
    const resolved = ciRange();
    range = resolved.range;
    console.log(`check-commit-identity: ${resolved.why}`);
  } catch (error) {
    console.error(
      `check-commit-identity: --ci cannot resolve the range: ${String(error.message || error).trim()}\n` +
        "The workflow fetches the base to refs/remotes/origin/pr-base, the head to refs/remotes/origin/pr-head and master to refs/remotes/origin/master; a missing one means that fetch did not run, not that there is nothing to check.",
    );
    process.exit(2);
  }
} else {
  range = args.find((arg) => !arg.startsWith("--")) || "origin/master..HEAD";
}

const baseRef = ci ? null : baseRefOf(range);
if (baseRef) {
  const before = shaOf(baseRef);
  const failure = noFetch ? null : refresh(baseRef);
  const after = shaOf(baseRef);
  if (!after) {
    console.error(
      `check-commit-identity: ${baseRef} cannot be resolved${failure ? ` and could not be fetched (${failure})` : ""}, so the range ${range} would measure nothing. Fetch the base, pass an explicit range, or pass --no-fetch if the ref exists but the network does not.`,
    );
    process.exit(2);
  }
  const where = `${after.slice(0, 8)} (${describeRef(baseRef, after)})`;
  if (failure) {
    console.log(
      `check-commit-identity: could not fetch ${baseRef} (${failure}); counting against ${baseRef} at ${where}, which may be stale - the count is only as good as that commit`,
    );
  } else if (noFetch) {
    console.log(`check-commit-identity: counting against ${baseRef} at ${where}, as it stands - not fetched (--no-fetch)`);
  } else if (before && before !== after) {
    console.log(
      `check-commit-identity: ${baseRef} moved ${before.slice(0, 8)} -> ${after.slice(0, 8)} on fetch; counting against ${where}`,
    );
  } else {
    console.log(`check-commit-identity: counting against ${baseRef} at ${where}`);
  }
}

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
  // Before a push this is a lane with nothing to send, and there is nothing to answer for.
  // On a runner it is a gate that measured nothing, which is not the same claim as a clean
  // range: a push whose `before` is all zeros has no earlier commit to compare against, and
  // printing "ok" there is the sentence this file's own header says exit 2 exists for. So the
  // two modes answer differently, and the spec pins both.
  if (ci) {
    console.error(
      `check-commit-identity: ${range} is empty, so this run measured nothing - an empty range is not a clean one, and it exits 2 rather than print ok. ` +
        "A push whose `before` is all zeros has no earlier commit to measure from, and a pull request whose head is already in its base adds no commit to judge: in both cases the identity of what lands cannot be established here, so it is not reported as established.",
    );
    process.exit(2);
  }
  console.log(`check-commit-identity: nothing in ${range}, ok`);
  process.exit(0);
}

// Whitespace is the failure this message exists for. `git am` collapses the two spaces in
// "Zeyad  Ali" to one, `git log` still reads as two at a glance, and a lane concludes the
// gate is wrong instead of the commit - two lanes spent a morning on exactly that, and one
// of them reported a head that could never have been pushed. So both sides are printed with
// their spaces escaped, and a name that differs only in whitespace says so in words.
const escaped = (text) =>
  String(text).replace(/[\t\n\r]/g, (c) => ({ "\t": "\\t", "\n": "\\n", "\r": "\\r" })[c]).replace(/ /g, "\\x20");
const spaceCount = (text) => (String(text).match(/ /g) || []).length;
const identityProblem = (field, name, email) => {
  if (name === NAME && email === EMAIL) return null;
  const seen = `"${escaped(name)} <${escaped(email)}>"`;
  const wanted = `"${escaped(NAME)} <${escaped(EMAIL)}>"`;
  const onlyWhitespace = email === EMAIL && name.replace(/\s/g, "") === NAME.replace(/\s/g, "");
  const tail = onlyWhitespace
    ? ` - the names differ only in whitespace: ${spaceCount(name)} space(s) in the observed name, ${spaceCount(NAME)} in the expected one, so this is a collapsed or doubled space rather than another person`
    : "";
  return `${field} is ${seen}, must be ${wanted}${tail}`;
};

const failures = [];
for (const commit of commits) {
  const problems = [];
  const author = identityProblem("author", commit.an, commit.ae);
  if (author) problems.push(author);
  const committer = identityProblem("committer", commit.cn, commit.ce);
  if (committer) problems.push(committer);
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

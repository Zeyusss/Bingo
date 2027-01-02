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
 *   node scripts/check-commit-identity.js --pull <n>   # the pull this range belongs to, when nothing else names it
 *
 * Exit 0 when every commit in the range is clean, 1 otherwise, 2 when the range cannot
 * be read - and, in --ci, 2 as well rather than reading a range that is not the event's, and
 * 2 when the range it resolved is empty: a run that measured nothing has not established that
 * anything is clean.
 *
 * Two more causes exit 2, and both are "could not check" rather than "found a problem": a pull
 * request whose payload names no pull, and a run that cannot read `refs/pull/<n>/head` from origin.
 * The second fires on a plain local run too, on a box that cannot reach the origin, so a lane
 * offline sees 2 rather than a pass it did not earn. Exit 2 fails the step exactly as 1 does -
 * ci.yml runs this under `set -o pipefail` with no continue-on-error - so neither is a way past
 * the gate.
 *
 * When git is what failed, the message carries git's own error text rather than the command the
 * wrapper ran, because "fatal: could not read from remote repository" is what tells a reader which
 * thing went wrong. A git that fails with nothing on stderr is the one case where there is no such
 * text, and the line says so - "git said nothing; the wrapper reported" - rather than putting the
 * wrapper's "Command failed: git ..." under git's name.
 *
 * A run at a tip evaluates the tip's own code. ci.yml checks out the commit that was pushed, so
 * the script a run executes is the one in that commit - which means a change to this file is
 * judged by the changed file, including on the landing that carries the change. That is worth
 * saying because the opposite is the easy assumption: reasoning from the base version gets the
 * answer backwards whenever the change touches the check itself. It did on #2153, whose commit
 * body still predicts a red on its own landing; that landing went green, because the run used
 * the fixed gate. So before predicting what this gate will say about a change to it, ask which
 * version of it the run will execute - base and head are different answers here, and only one of
 * them is the answer.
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
 * The range says which commits are judged. It does not say which pull they belong to, and that
 * was the other half of the rule missing: this gate accepted any `(#<number>)` at the end of a
 * subject, so a lane that could not find its pull number wrote a plausible one instead - this
 * lane did, on two subjects, and what caught it was a person reading the titles, not this file.
 * So the number is read from the event and every subject in the range must name that pull: the
 * payload's `pull_request.number` on a pull request, the `merge/pr-<n>` ref on a push that
 * creates a merge branch. Where the event names no single pull, as on a push to master, the
 * number must still name a pull that exists - the gate asks origin for `refs/pull/<n>/head`,
 * the ref GitHub keeps for every pull it has opened. A gate that cannot read those refs does
 * not pass: it exits 2 and says so, because "I could not check" and "there is nothing to
 * check" are the two sentences this file exists to keep apart.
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
const fs = require("node:fs");

// Two spaces between the names, exactly as the account carries them.
const NAME = "Zeyad  Ali";
const EMAIL = "dght839@gmail.com";
const PR_REFERENCE = /\(#(\d+)\)$/;
const TRAILER = /^co-authored-by:/im;
// Attribution only. A message may explain the tool by name - that is history worth
// keeping - but it may not attribute the commit to it. So the name is refused in the
// subject and in a trailer-shaped line, not in ordinary prose.
const TOOL_NAME = /\binstinct\b/i;
const TRAILER_LINE = /^[A-Za-z][A-Za-z-]*:.*$/m;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// `patch-id` reads a diff on stdin, and the diff of a commit is what identifies the change after a
// rewrite has changed its sha.
function gitWithInput(args, input) {
  return execFileSync("git", args, { encoding: "utf8", input }).trim();
}

// git's own words about a failure, not the wrapper's.
//
// execFileSync throws an Error whose `message` is "Command failed: git <args>" followed by git's
// stderr, and whose `stderr` is that stderr on its own. Reading `message` and keeping its first
// line therefore printed the command and dropped what git said - and on a fetch that is the whole
// answer: "fatal: could not read from remote repository" is the line that tells a reader whether
// the ref is missing, the network is down or the credential expired. A gate that says only
// "Command failed: git fetch" sends its reader to the step to find out what this file already knew.
//
// A git that fails with nothing on stderr leaves only the wrapper's sentence, which is not git
// speaking - so `fromStderr` travels with the text and the printers below label the two cases
// differently. Without it the fallback was printed under "git said:", which told a reader that git
// had said something git never said.
function gitFailure(error) {
  const stderr = String((error && error.stderr) || "").trim();
  const source = stderr || String((error && error.message) || error);
  const text = source
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter(Boolean)
    .join("\n");
  return { text, fromStderr: Boolean(stderr) };
}

// The failure on lines of its own, under the sentence that says what could not be read. Inline, a
// multi-line failure ran into the rest of the message and read as the gate's own opinion rather
// than as git's report. The label names who is speaking: git when the text came from git's stderr,
// and the wrapper - by name - when git failed without saying anything.
function printFailure(failure, subject = "git", write = console.error) {
  const label = failure.fromStderr ? `${subject} said` : "git said nothing; the wrapper reported";
  const [first, ...rest] = failure.text.split("\n");
  write(`  ${label}: ${first}`);
  for (const line of rest) write(`    ${line}`);
}

// The ref this push moved, out of the event payload. Empty when there is no payload to read,
// which is the ordinary state of a run on a box rather than on a runner.
function pushTarget() {
  const payloadPath = process.env.GITHUB_EVENT_PATH || "";
  if (!payloadPath) return "";
  try {
    return String(JSON.parse(fs.readFileSync(payloadPath, "utf8"))?.ref || "");
  } catch {
    return "";
  }
}

// A commit that is already on master is not this push's to answer for. The range a force-push
// reports is `before..after`, and after a rebase `after` contains master's own commits - the ones
// that landed since the branch's old tip - so judging everything in the range refuses history on
// every rebase push, and nobody can amend a commit that is already landed. The landing push is the
// exception and is judged whole: there the commits in the range are the ones landing.
/**
 * The step outputs this run publishes, so the next step reads the range from a value rather than
 * from a sentence in a log.
 *
 * The step after this one used to `sed` the range out of this script's own log line, and this script
 * has more than one honest way to end: "N commit(s) in <range> ok" and "nothing in this range is this
 * run's to judge". The sed understood the first and not the second, so a run that measured a range
 * and found nothing in it to judge made the next step print "the identity step reported no range, so
 * this measured nothing" - a claim about a measurement it had not taken. Two step outputs are the
 * interface now, and the log line stays a sentence for a person.
 */
function publishRange(range, judged) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  try {
    fs.appendFileSync(out, `range=${range}\njudged=${judged}\n`);
  } catch (error) {
    console.error(`check-commit-identity: could not write the step outputs to ${out}: ${error.message}`);
  }
}

function isOnMaster(sha) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/master"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

// The pull this range belongs to, when the event or the command line names one.
//
// Three sources, in the order that trusts them: an explicit --pull (a lane that knows its
// number), the CI payload's own `pull_request.number`, and the ref a merge branch was pushed
// to. Anything else is no answer, and no answer is reported as no answer - the caller decides
// whether it can still check the number another way (existence) or has to stop.
function expectedPull(explicit) {
  const named = String(explicit || process.env.PR_NUMBER || "").trim();
  if (/^\d+$/.test(named)) return { number: Number(named), why: "--pull" };

  const payloadPath = process.env.GITHUB_EVENT_PATH || "";
  if (!payloadPath) return null;
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(payloadPath, "utf8"));
  } catch {
    return null;
  }
  const fromPayload = payload?.pull_request?.number;
  if (Number.isInteger(fromPayload)) {
    return { number: fromPayload, why: "the event payload's pull_request.number" };
  }
  const ref = String(payload?.ref || "");
  const merge = /^refs\/heads\/merge\/pr-(\d+)$/.exec(ref);
  if (merge) return { number: Number(merge[1]), why: `the pushed ref ${ref}` };
  return null;
}

// Which of these numbers name a pull this repository has. One `ls-remote` for the whole set,
// because the answer is one fact per number and the round trip is the cost.
//
// `refs/pull/<n>/head` is what GitHub keeps for every pull it has opened, including after the
// branch is deleted and the pull is closed, so its absence is the number naming nothing. This is
// existence and nothing more: a ref that is there says the pull exists, not that any commit in
// this range belongs to it - `pullsThatContain` below is the second half, and until it was added
// this comment's claim was read as if it covered both. The caller refuses rather than passing when
// this cannot be read: a made-up number is exactly the shape that gets through when the check
// quietly gives up.
function pullsThatExist(numbers) {
  const refs = numbers.map((number) => `refs/pull/${number}/head`);
  try {
    const out = execFileSync("git", ["ls-remote", "--quiet", "origin", ...refs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FETCH_TIMEOUT_MS,
    });
    const found = new Set();
    for (const line of out.split("\n")) {
      const match = /^refs\/pull\/(\d+)\/head$/.exec((line.split("\t")[1] || "").trim());
      if (match) found.add(Number(match[1]));
    }
    return { found };
  } catch (error) {
    return { error: "cannot read the pull refs from origin", failure: gitFailure(error) };
  }
}

// Which of those pulls actually contain these commits.
//
// A number that names a pull is not the same as a commit that belongs to it, and that difference
// is what let a borrowed number through: a lane wrote (#2137) into a subject before its own pull
// existed, #2137 was another lane's open pull, `refs/pull/2137/head` was there, and the existence
// check passed on a commit that pull has never contained. Membership is the fact that separates
// them, and it is answerable from the ref the existence check already asks for.
//
// `git merge-base --is-ancestor <commit> <pull head>` is the question: a pull's head is the tip of
// its branch, so every commit the pull adds is an ancestor of it. One fetch per named pull, into a
// namespace of this gate's own so a lane's own refs are never touched.
//
// Ancestry alone was wrong, and #2139's own landing is the measurement: 4bd5ae36 on master and
// 50a48da0 at refs/pull/2139/head carry one change and neither is an ancestor of the other,
// because a rebase-merge does not land the pull's commits - it lands rewrites of them, with the
// same patch and a different sha. The gate was written for a merge commit, which does contain its
// pull's head, and this repository rebase-merges, so from the moment this check existed every
// landing was refused for belonging to a pull it belonged to exactly. So the question is asked a
// second way, by content: the landed commit's changed lines against the pull's own commits, and
// against the pull's whole diff for a squash landing.
//
// That second way was a patch-id comparison until #2756 landed, and a patch-id turned out to be
// the wrong instrument for it - see the note beside `changedLinesOfPatch` for the measurement.
//
// It is asked where the range is NOT one pull: on a pull request the range is the pull's own
// commits and the number has already been held against it, so there is nothing left for membership
// to add. Everywhere else - a landing, a push whose event named no pull - the range can carry any
// number at all, and this is the only thing that ties it to the pull it claims.
// The changed lines a patch carries, per file, in order: the `+` and `-` lines themselves and
// nothing else. This replaces the patch-id comparison that used to answer the same question, and
// the reason is a measurement rather than a preference.
//
// `git patch-id` hashes the change IN ITS SURROUNDINGS: the context lines of each hunk are part of
// what it hashes, so the same inserted line, in a file whose neighbouring lines moved, produces a
// different id. Measured on #2756's landing: `12b863d5` carries `#2756`'s change with every changed
// line identical to the pull's, and its patch-id is `1c56bc83` where the pull's is `e1d77a28`,
// because #2757 had edited the same two files on master first. The gate read that as "the pull has
// never contained this commit" and red master's own tip on a landing that was correct.
//
// So membership is answered by the thing that identifies a change and is insensitive to its
// surroundings: the changed lines, per file, in order. It is the comparison the verdict gate's
// `sameChange` already uses for the same reason.
function changedLinesOfPatch(text) {
  const files = new Map();
  let path = null;
  // The header of the current file, from its `diff --git` line to its first `@@`. Skipped by
  // position rather than by prefix: a line of content beginning `++` renders as `+++...` in a diff,
  // and a prefix test drops it. Measured before this was positional: a diff adding the line
  // `++extra` and a diff adding nothing parsed to the same thing, so two different patches compared
  // equal and a membership test said yes to a commit the pull never contained.
  let inHeader = false;
  for (const line of String(text).split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = / b\/(.+)$/.exec(line);
      path = match ? match[1] : null;
      if (path && !files.has(path)) files.set(path, []);
      inHeader = true;
      continue;
    }
    if (!path) continue;
    if (inHeader) {
      if (line.startsWith("@@")) inHeader = false;
      else continue;
    }
    if (line.startsWith("@@")) continue;
    if (line.startsWith("+") || line.startsWith("-")) files.get(path).push(line);
  }
  return files;
}

const changedLinesOfCommit = (sha) => changedLinesOfPatch(git(["show", "--no-color", "--format=", sha]));
const changedLinesOfDiff = (from, to) => changedLinesOfPatch(git(["diff", "--no-color", from, to]));

// Same files, and the same changed lines in the same order. A commit with an empty diff has no
// changed lines, and a rewrite of one cannot be recognised by content - stated here because it is
// the one shape this question cannot answer, and it was true of the patch-id comparison too.
function sameChangedLines(one, two) {
  const left = [...one.keys()].sort();
  const right = [...two.keys()].sort();
  if (left.length !== right.length || left.some((path, index) => path !== right[index])) return false;
  return left.every((path) => {
    const a = one.get(path);
    const b = two.get(path);
    return a.length === b.length && a.every((line, index) => line === b[index]);
  });
}

// Whether `sha` is the pull's change under another name.
//
// The base of the whole-pull diff is the merge base of the landed commit's parent and the pull
// head, NOT `git diff <landed parent> <pull head>`. Measured on #2139: the wrong base answers
// c7d6418d where the pull's own diff is 6ce78740, so it would have refused a correct landing for
// carrying the base branch's newer commits in the comparison.
function containsByContent(sha, head) {
  try {
    const landed = changedLinesOfCommit(sha);
    if (landed.size === 0) return { contains: false };
    const parent = git(["rev-parse", "--verify", `${sha}^{commit}^`]);
    const base = git(["merge-base", parent, head]);
    for (const commit of git(["rev-list", head, "--not", base]).split("\n").filter(Boolean)) {
      if (sameChangedLines(changedLinesOfCommit(commit), landed)) return { contains: true };
    }
    return { contains: sameChangedLines(changedLinesOfDiff(base, head), landed) };
  } catch (error) {
    return { error: "the gate could not compare this commit with the pull's own diff", failure: gitFailure(error) };
  }
}

// What origin currently says the pull's head is, for the message when the fetch fails. Best effort:
// the point is to name a sha the reader can compare with the one the ref held, not to decide
// anything from it.
function remoteHeadOf(number) {
  try {
    const out = execFileSync("git", ["ls-remote", "origin", `refs/pull/${number}/head`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: FETCH_TIMEOUT_MS,
    }).trim();
    return out ? out.split(/\s+/)[0] : null;
  } catch {
    return null;
  }
}

function pullsThatContain(numbers, commits) {
  const heads = new Map();
  for (const number of numbers) {
    const local = `refs/gate/pull-${number}`;
    // Forced, because this ref is the gate's own: it created it on an earlier run, nothing else
    // writes it and nothing else reads it, so a head that moved - every amend, every rebase, every
    // force-push - has to update it rather than being rejected as a non-fast-forward. Without the
    // force, a lane whose head moved got a rejected fetch, and the gate reported that as "could not
    // check" (exit 2), which reads as a problem with the cut rather than as the gate's own debris.
    // Read quietly and with git's stderr discarded: on a first run this ref does not exist, and
    // `rev-parse --verify` answers that with `fatal: Needed a single revision` on stderr. Passing
    // that through put a fatal in every lane's terminal and red four cases in
    // commit-identity-gate.spec.ts that assert a clean stderr - the probe's own noise, reported as
    // the gate's finding. A missing ref is the normal first-run answer, not something to say.
    let held = null;
    try {
      held = execFileSync("git", ["rev-parse", "--quiet", "--verify", `${local}^{commit}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      held = null;
    }
    try {
      execFileSync("git", ["fetch", "--quiet", "--no-tags", "origin", `+refs/pull/${number}/head:${local}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: FETCH_TIMEOUT_MS,
      });
      heads.set(number, git(["rev-parse", "--verify", `${local}^{commit}`]));
    } catch (error) {
      // A forced fetch of a ref that exists can still fail - no network, no such pull, a remote that
      // refused - and that is a real could-not-check. The message names the ref, what it held before
      // the fetch and what origin says the head is, so the reader can tell a stale ref from a
      // refusal without knowing this file.
      const remote = remoteHeadOf(number);
      return {
        error:
          `${local} could not be fetched: it held ${held ? held.slice(0, 8) : "nothing"}` +
          `, and refs/pull/${number}/head is ${remote ? remote.slice(0, 8) : "unreadable"}`,
        failure: gitFailure(error),
      };
    }
  }
  const outside = new Map();
  for (const commit of commits) {
    for (const [number, head] of heads) {
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", commit.sha, head], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        // `merge-base --is-ancestor` exits 1 for the answer this asks for - not an ancestor - and
        // any other status is git failing to answer at all: a missing object, a bad ref, a fetch
        // that did not bring what it said it did. Reading every throw as "not contained" turned a
        // git that could not answer into a refusal naming the commit, which sends a reader looking
        // for a mistake in a commit that has none. A gate that cannot answer says so and exits 2.
        if (error && error.status === 1) {
          // Not an ancestor. A rewrite is not an ancestor of the pull's head and is still that
          // pull's change, so the question is asked again by content before the commit is refused.
          const rewritten = containsByContent(commit.sha, head);
          if (rewritten.error) {
            return {
              error: `the gate could not compare ${commit.sha.slice(0, 8)} with pull #${number}'s own diff`,
              failure: rewritten.failure,
            };
          }
          if (rewritten.contains) continue;
          const list = outside.get(commit.sha) ?? [];
          list.push(number);
          outside.set(commit.sha, list);
        } else {
          return {
            error: `the gate could not read whether ${commit.sha.slice(0, 8)} is in pull #${number}`,
            failure: gitFailure(error),
          };
        }
      }
    }
  }
  return { outside };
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
    return gitFailure(error);
  }
}

const args = process.argv.slice(2);
const ci = args.includes("--ci");
const noFetch = args.includes("--no-fetch");
// `--pull <n>` names the pull a lane already knows. Its value is a number, not a range, so it is
// taken out of the positional search rather than being read as one.
const pullAt = args.findIndex((arg) => arg === "--pull");
const pullArg = pullAt === -1 ? "" : String(args[pullAt + 1] || "");
const positional = args.filter((arg, index) => !arg.startsWith("--") && index !== (pullAt === -1 ? -1 : pullAt + 1));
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
  range = positional[0] || "origin/master..HEAD";
}

const baseRef = ci ? null : baseRefOf(range);
if (baseRef) {
  const before = shaOf(baseRef);
  const failure = noFetch ? null : refresh(baseRef);
  const after = shaOf(baseRef);
  if (!after) {
    console.error(
      `check-commit-identity: ${baseRef} cannot be resolved${failure ? " and could not be fetched" : ""}, so the range ${range} would measure nothing. Fetch the base, pass an explicit range, or pass --no-fetch if the ref exists but the network does not.`,
    );
    if (failure) printFailure(failure);
    process.exit(2);
  }
  const where = `${after.slice(0, 8)} (${describeRef(baseRef, after)})`;
  if (failure) {
    console.log(
      `check-commit-identity: could not fetch ${baseRef}; counting against ${baseRef} at ${where}, which may be stale - the count is only as good as that commit`,
    );
    printFailure(failure, "git", console.log);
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

// The count is printed with the base it was counted against, on the same line. "3 of 4 commit(s)
// refused" is the same sentence whether the range held four commits or four hundred, and the base
// was on a line above that a reader had to scroll back to - or, on a landing where the range comes
// from the event, was never printed at all.
const countedAgainst = (() => {
  const left = range.includes("..") ? range.split("..")[0].trim() : "";
  if (!left) return "the whole history this range reaches, which has no base to name";
  const sha = shaOf(left);
  if (!sha) return `${left}, which cannot be resolved here, so the count names no base commit`;
  return `${left} at ${sha.slice(0, 8)} (${describeRef(left, sha)})`;
})();

let out;
try {
  out = execFileSync(
    "git",
    ["log", "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s%x1f%B%x1e", range],
    { encoding: "utf8" },
  );
} catch (error) {
  console.error(
    `check-commit-identity: cannot read the range ${range}, so this run measured nothing. It exits 2 rather than reporting a clean range.`,
  );
  printFailure(gitFailure(error));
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

// The pull this range belongs to, and the pulls that exist. Both are resolved once, here,
// rather than per commit: they are one fact each, and a question asked inside the loop is a
// question that can be answered differently for two commits of the same range.
const expected = expectedPull(pullArg);
const event = process.env.GITHUB_EVENT_NAME || "";
if (ci && !expected && (event === "pull_request" || event === "pull_request_target")) {
  console.error(
    "check-commit-identity: --ci cannot tell which pull this range belongs to. The event is a pull " +
      "request and the payload names no pull_request.number, so a subject's (#<n>) could be any number " +
      "at all and this gate would be checking the shape of the reference rather than the reference. It " +
      "exits 2 rather than passing: give the step GITHUB_EVENT_PATH, which the runner sets, or pass " +
      "--pull <n>.",
  );
  process.exit(2);
}

// A push that is not the landing judges the commits it introduces. The landing push judges the
// whole range, because there the range is the landing.
//
// The ref is the only thing that tells the two apart, and on a runner the workflow fetches master
// before this runs - so on a landing, refs/remotes/origin/master is already the pushed tip and
// every commit in the range is an ancestor of it. Without the ref, the filter would set the
// landing aside and report that there was nothing to judge, which is a false sentence about the
// one push this gate exists for. So an unreadable payload on a push is exit 2, not a skip.
const target = pushTarget();
if (ci && event === "push" && !target) {
  console.error(
    "check-commit-identity: --ci cannot read the ref this push moved. The event is a push and its " +
      "payload names no ref, so this gate cannot tell a landing from a branch push - and the two are " +
      "judged differently, because a landing's commits are all ancestors of the master this workflow " +
      "fetched and a branch push's are not. It exits 2 rather than concluding that there is nothing to " +
      "judge: a gate that answers an unreadable environment with a pass is the failure this file was " +
      "written about. Give the step GITHUB_EVENT_PATH, which the runner always writes.",
  );
  process.exit(2);
}
const landing = target === "refs/heads/master";

// The ancestor exclusion is a property of the question, not of the event: a commit already on
// master is not this run's to answer for, whichever way the range was named. It used to be gated
// on the CI push, so the same commit was refused by an explicit range and skipped by the default
// one - an answer that depended on how the gate was invoked, which is the class of defect this
// change is about. The landing push keeps its carve-out: there the range is the landing.
let judged = commits;
if (!landing) {
  judged = commits.filter((commit) => !isOnMaster(commit.sha));
  const alreadyLanded = commits.length - judged.length;
  if (alreadyLanded > 0) {
    console.log(
      `check-commit-identity: ${alreadyLanded} of the ${commits.length} commit(s) in this range are already on ` +
        "master, so this run does not answer for them - a rebase brings master's own commits into the range, " +
        "and nobody can amend a commit that has landed",
    );
  }
}
if (judged.length === 0) {
  publishRange(range, 0);
  console.log(
    "check-commit-identity: nothing in this range is this run's to judge - every commit in it is already master's",
  );
  process.exit(0);
}

if (expected) {
  console.log(
    `check-commit-identity: this range is pull #${expected.number} (${expected.why}), and every subject in it must name that pull`,
  );
} else if (event === "push" && landing) {
  console.log(
    "check-commit-identity: a landing push names no single pull - several may land in one range - so each " +
      "subject's number is checked for the pull it names existing, not against one pull. The number is held " +
      "against the pull itself on the pull request and on the merge branch, which is where a cut is judged",
  );
} else if (event === "push") {
  console.log(
    "check-commit-identity: this push's event named no pull, so each subject's number is checked for the pull " +
      "it names existing rather than against one pull - the merge/pr-<n> ref and a pull request's payload are " +
      "what name the pull, and neither was readable here",
  );
}

const referenced = [
  ...new Set(
    judged
      .map((commit) => PR_REFERENCE.exec(commit.subject))
      .filter(Boolean)
      .map((match) => Number(match[1])),
  ),
];
let existing = null;
if (referenced.length > 0) {
  const existence = pullsThatExist(referenced);
  if (existence.error) {
    console.error(
      `check-commit-identity: ${existence.error}, so it cannot tell ` +
        `whether ${referenced.map((n) => `#${n}`).join(", ")} name pulls that exist. A gate that could not check ` +
        "is not a gate that passed: it exits 2. Run it where origin is reachable and carries refs/pull/<n>/head " +
        "(git ls-remote origin refs/pull/<n>/head), or pass --pull <n> for the pull this range belongs to.",
    );
    printFailure(existence.failure, "origin");
    process.exit(2);
  }
  existing = existence.found;
}

// Membership, where the range is not one pull's own commits: the numbers that exist are then the
// only candidates, and the question is whether this range's commits are in them. On a pull request
// or a merge branch the range is the pull's own, and the number has already been held against it.
let containing = null;
if (!expected && existing && existing.size > 0) {
  const membership = pullsThatContain([...existing].sort((a, b) => a - b), judged);
  if (membership.error) {
    console.error(
      `check-commit-identity: ${membership.error}, so it cannot tell membership from a number that merely ` +
        "exists. A gate that could not check is not a gate that passed: it exits 2.",
    );
    if (membership.failure) printFailure(membership.failure);
    process.exit(2);
  }
  containing = membership.outside;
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
for (const commit of judged) {
  const problems = [];
  const author = identityProblem("author", commit.an, commit.ae);
  if (author) problems.push(author);
  const committer = identityProblem("committer", commit.cn, commit.ce);
  if (committer) problems.push(committer);
  const reference = PR_REFERENCE.exec(commit.subject);
  if (!reference) {
    problems.push(`subject does not end in (#<pr number>): "${commit.subject}"`);
  } else {
    const number = Number(reference[1]);
    if (expected && number !== expected.number) {
      problems.push(
        `subject names pull #${number}, and this range is pull #${expected.number} (${expected.why}) - the ` +
          `number has to be the pull's own, not one that merely looks like it`,
      );
    }
    const outside = containing && containing.get(commit.sha);
    if (outside && outside.includes(number)) {
      problems.push(
        `subject names pull #${number}, and ${commit.sha.slice(0, 8)} is not one of its commits - ` +
          `refs/pull/${number}/head exists, so the number names a pull, but this commit is not an ancestor of ` +
          `that head and the pull has never contained it`,
      );
    }
    if (existing && !existing.has(number)) {
      problems.push(
        `subject names pull #${number}, and this repository has no pull #${number} - refs/pull/${number}/head ` +
          `is not there, so the number names nothing`,
      );
    }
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
  console.error(
    `check-commit-identity: ${failures.length} of ${judged.length} commit(s) in ${range} refused, counted against ${countedAgainst}`,
  );
  for (const failure of failures) {
    console.error(`  ${failure.sha.slice(0, 8)} ${failure.subject}`);
    for (const problem of failure.problems) console.error(`    - ${problem}`);
  }
  // The remedy is printed for the kind of problem that was found. An amend sets both identity
  // fields and nothing else, so attaching it to a refusal about a number told a lane to run a
  // command that could not change what was refused.
  const identityRefused = failures.some((failure) =>
    failure.problems.some((problem) => /^(author|committer) is /.test(problem)),
  );
  if (identityRefused) {
    console.error(
      "Fix the identity with the four variables on one amend, which sets both fields at once:\n" +
        "  GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \\\n" +
        "  GIT_COMMITTER_NAME='Zeyad  Ali' GIT_COMMITTER_EMAIL=dght839@gmail.com \\\n" +
        "  git commit --amend --reset-author --no-edit\n" +
        "A rebase, a cherry-pick or `git am` re-creates the commit with this machine's config as the committer while the author survives, so a replay is where the committer goes wrong - `--author=` alone does not set it.",
    );
  }
  if (failures.some((failure) => failure.problems.some((problem) => problem.startsWith("subject names pull")))) {
    console.error(
      "Fix the number by putting the pull's own in the subject - the pull this branch is, not one that reads " +
        "plausibly and not a placeholder:\n" +
        "  git commit --amend -m \"<subject> (#<the pull's number>)\"\n" +
        "A number that names no pull in this repository is a number nobody can follow to a review, and the gate " +
        "refuses it even when everything else about the commit is right.",
    );
  }
  process.exit(1);
}

publishRange(range, judged.length);
console.log(`check-commit-identity: ${judged.length} commit(s) in ${range} ok, counted against ${countedAgainst}`);
process.exit(0);

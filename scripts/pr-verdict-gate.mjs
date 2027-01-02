#!/usr/bin/env node
// Fails a pull request whose body carries no verdict naming the head being merged.
//
// Why this exists: #1332 merged with no review. It was rebase-merged, so every commit in
// it carries one committer timestamp thirteen minutes before the merge, and no commit a
// reviewer could have read is the commit that merged. Nothing mechanical objected - there
// is no branch protection and no required check - so the only gate was a person reading
// the pull request body's own conditions, and the body itself said two of its commits
// should not merge before being read. A promise in prose is not a gate.
//
// The rule: the body carries a line
//
//   Reviewed-by: <agent or name>, head <sha>
//
// where <sha> is the head commit being merged, or that commit's tree object. `tree` is
// accepted as a second spelling of `head`, because that is the word we had been using and
// a verdict written in it should not be thrown away - but `head` is the documented field,
// because a commit sha is what is normally compared and the document should say what the
// code does. A verdict naming the head's tree matches too: `git rev-parse <head>^{tree}`
// is the tree, and a reviewer who quotes it is naming the same thing.
//
// A third field, `patch-id`, is on the line, and a line carrying the id this gate computes is
// admitted on it:
//
//   Reviewed-by: <agent or name>, patch-id <40 hex>
//
// On 2026-12-12 twenty-two pull requests landed here, every landing moved master, every moved
// master replayed the queued cuts, and every replay forced both reviewing lanes to re-record a
// line naming a tree whose content neither of them had changed its mind about. The field that
// answers that is not this one - it is the RANGE. A line naming `range <base>..<head>` has its diff
// compared to the diff being merged: same file set, then the changed lines of each file in order
// with the code they sit beside, then the blobs when both sides were cut from the same base. A
// replay that moves the base and leaves the content alone still matches, which is what "this is the
// content that was read" has to mean. That comparison is `sameChange`, and it is the only identity
// here that survives a context move. The head and the tree are not legacy fields and they are not
// wrong: they are what the gate can check with no git arithmetic at all, and what a reader wants
// to see. They are simply not what survives a replay, so a verdict written to outlive one names a
// range - `head <sha>, tree <sha>, patch-id <id>, range <base>..<head>` is the whole line, and
// the first three are for the reader while the range is what the gate compares.
//
// THE COMMENTS ARE READ TOO, AND THE CHANNEL CARRIES NO WEIGHT. Reviewers post their verdict as a
// comment, and until this existed a fully signed pull read as a missing review: the workflow took the
// body alone, so the workaround was a person copying signature lines into the body by hand - two of
// five landings on 25 Dec, again on #2997, repeatedly on 30 Dec - and every copy is a chance to paste
// the wrong coordinates into the artefact the gate trusts. The gate now reads the body and the
// comments, each parsed on its own so a fence opened in one source cannot swallow the next, and a
// line means the same thing in either place. That is safe rather than merely convenient because the
// line names what it reviewed: a signature cannot be moved from one diff to another by editing or
// deleting a comment, since the diff it names cannot change without becoming a different diff.
//
// A COMMENT COUNTS ONLY FROM THE WRITE SET, AND THAT IS A COARSE FILTER. A body line can only come
// from someone who can write the body; anyone who can comment can comment. So a comment is read only
// when its author's `author_association` is OWNER, MEMBER or COLLABORATOR. On a public repository that
// is doing real work: it keeps an outsider from commenting a signature line and having it counted.
//
// WHAT IT DOES NOT DO, because a reader will otherwise take it for the lane check it is not: every
// lane here acts through the owner's identity, so OWNER admits a cutter commenting on its own pull
// exactly as readily as a reviewer. The association says the author could have written the body; it
// says nothing about which lane wrote the line, and nothing here can, since the lines all arrive from
// one account.
//
// THE LINE MAY NAME THE PATCH-ID AND NOTHING ELSE, and that is the shape that survives a test-only
// commit on top. #2998 was one file of test added to a signed cut: the head moved, the tree moved,
// and the change the reviewers read did not - and the range form failed there too, because the
// range's own diff had changed with the head. A line naming only the patch-id of the diff reviewed
// is admitted by comparing that id, whole, to the id this gate computes from the merge base; no
// head, no tree and no base are required, because the id is the claim.
//
// A comment is read at check time, so an edit or a deletion before the run is seen: the same trust
// level as the body, which the workflow also re-reads at check time rather than taking from the event
// payload. What the gate cannot see is a signature deleted before it ran, and that is stated here
// rather than left to be discovered.
//
// The patch-id is the gate's own arithmetic and never a number the body supplies. The gate resolves
// the merge base of --base and --head itself, takes `git diff <merge-base> <head>`, and reads the id
// out of `git patch-id --stable`, whole and never by prefix. Two ways that could have weakened it:
//   - a patch-id computed over a base the branch does not contain. `git diff <master> <head>`
//     two-dot shows master's own newer commits as reversions and reads exactly like a clean diff.
//     So the gate never diffs base..head: it diffs the merge base it resolved to the head, which is
//     the branch's own change and nothing else.
//   - a patch-id it cannot recompute. No base, commits not in this checkout, no merge base, an
//     empty diff, a git that prints nothing readable: the id is empty and the message says which of
//     those it hit.
//
// Where it is used, stated exactly, because this paragraph has now cost lanes work twice: the
// asymmetry that cost four reissues on 2026-12-24, and then a header that still described it after
// the code had changed, which is what the 2026-12-30 report was about. The patch-id is COMPARED on
// BOTH sides. On the refusal side, `Refused-by: ..., patch-id <id>` blocks the cut when the id is
// the one the gate computed (`namesPatchId`). On the verdict side, a `Reviewed-by:` line carrying
// a patch-id is admitted when that id is the id the gate computed, on its own or beside a head, and the
// comparison is the admission - with no head, no tree and no base ON THE LINE required, because the
// id is the claim. A run with no `--base` still stops (exit 2): the gate has nothing to compute the
// id from, and that is a fact about the run rather than about the line. A line naming a head, a tree or a range is admitted by its own comparison instead: a range
// whose diff is the one being merged, or a head or a tree naming the head being merged.
//
// Which of the four to write, because they do not age alike:
//   - `patch-id <id>` alone, where the head may be force-pushed or deleted. It is the only field
//     that survives a new head over the same change, and the only one that still means something
//     after the old head is unreachable.
//   - `head <sha>, base <sha>` (or `head <sha>, range <base>..<head>`), where the head will
//     only gain commits or the old head stays reachable. A head naming the head being merged is
//     admitted with or without a base. A head-only line naming an older commit OF THIS PULL,
//     with no base, stops the run (exit 2, "a verdict line names a head and no base"): the gate
//     can see the commit and cannot reconstruct the diff the line signed. A head-only line
//     naming a sha that is not in this cut at all fails (exit 1, "names neither the head nor
//     its tree"). Both cases are measured, and the two codes are different instructions: exit 2
//     is a run that could not establish something, exit 1 is a line that does not name this
//     cut.
//   - A tree on its own is admitted when it names the head's tree, and it is the weakest of the
//     four: it says which content was read and not which base it was read against, and it stops
//     meaning anything the moment the content changes. Do not write it alone on a cut that may move.
// The id is always this gate's own arithmetic - `git diff <merge-base> <head>` and `git patch-id
// --stable`, whole and never by prefix - and never a number the body supplies.
//
// A refusal is the other half of a review:
//
//   Refused-by: <agent or name>, patch-id <40 hex>
//
// It names what it refuses with the same three fields a verdict uses - head, tree or patch-id - and
// it blocks that thing however many signatures sit beside it. On this side the patch-id is
// compared, which is the one place it is. One signature and one refusal on the
// same patch-id does not land. On 2026-12-17 four refusals reached the merge lane as messages and
// none reached a pull request body, so the gate never saw an objection and nothing but a person
// holding each cut kept them out; that is the shape the first case in
// tests/unit/pr-verdict-refusal.spec.ts pins.
//
// A refusal also says what it is about, because the two kinds clear differently:
//
//   Refused-by: <agent or name>, patch-id <id>, for: diff      - the content the reviewer examined
//   Refused-by: <agent or name>, head <sha>, for: subject      - the commit message
//
// `for: diff` blocks while the patch-id it names is the one being merged, which is what a refusal
// meant before the field existed - an absent `for:` reads as `diff`, so every refusal already in a
// body keeps its meaning and nothing needs retrofitting. `for: subject` blocks while the message it
// named is the message being merged, so an amend that fixes a subject clears it without anyone
// claiming the refusal was void. That is the case it exists for: #2605 was refused because the
// commit subject carried no pull number, the amend fixed exactly that, and the tree and the patch-id
// did not move - so a refusal naming the patch-id would have kept a repaired cut unlandable, and the
// body could not record the refusal honestly.
//
// A patch-id hashes the change and not the message, so `for: subject` needs a commit to read the
// subject from: a line carrying only a patch-id STOPS (exit 2) rather than blocking or passing on a
// subject it cannot recover. A `for:` with any other value is a line this cannot read and is refused
// by name rather than read as the default, and a `Reviewed-by:` line carrying `for:` is refused too -
// a signature with a condition attached is a refusal.
//
// How many signatures a cut needs is the caller's to declare: `--require-signatures <n>`, default 2.
// Two is the protocol's count - every cut here carries two verdict lines, money and security plus an
// independent reviewer, and AGENTS.md's landing command passes the number rather than relying on a
// default. The flag is a caller stating a count for this run and it is taken as given. The
// environment is not a caller: `PR_REQUIRE_SIGNATURES` is inherited, so a value left in a shell by
// another command reached this gate with nobody having decided it, and it could lower the count.
// It may raise it and never lower it. A money cut needs the lanes it is supposed to have rather than
// any one verdict line, and nothing in this tree decides which cuts are money cuts - so the merge
// lane passes 2 for those instead of this script inventing a classification it cannot see.
//
// The line starts at the left margin. A line indented four columns or more - a code block, a list
// continuation, a nested quote - is stripped before scanning, and a verdict-shaped line found there
// is refused by name rather than quietly ignored, because the failure that costs a review is a
// signature pasted into a list and the failure that costs more is a quoted example counted as one.
// Until this, only the fence rule knew that: it looked for ``` and ~~~, so a verdict quoted inside an
// indented block parsed as a real verdict and the protection was the example's content, not the rule.
// The indent is measured in COLUMNS, the way markdown measures it: a space is one column and a tab
// advances to the next multiple of four, so " \t" and "  \t" are both a code block on the rendered
// page. Counting whitespace characters instead let exactly those two shapes through, which a reviewer
// found by putting the same bytes through a gfm renderer and reading <pre><code> back. The rule does
// not reach a line indented by one to three columns; that still counts, and it is the edge this
// leaves. A fence that is never closed is refused by name too, rather than reported as silence.
//
// What this gate is NOT, said here so no reader mistakes a green check for more than it is:
//   - It proves a line exists in a body the pull request author can edit. It cannot show
//     that a review happened.
//   - It does not prove the reviewer is a second person, and it does not try to: it refuses a label
//     that matches an author or committer name on this pull, which is an identity and not a
//     personhood. A lane that signs with a colleague's name, or a person who signs with the same
//     name as an author by coincidence, is outside what a git commit can tell it.
//   - It compares a PRE-MERGE head. It cannot see the tree that lands: #1332 was
//     rebase-merged into new objects, and a conflict resolved at merge time can change the
//     tree with no re-check. The line is evidence of a review of a tree that was pushed,
//     not proof about the tree that merges.
//   - What decides a replay here is the text around the change, not a position in the file. Each run
//     of changed lines carries the unchanged line before it and the unchanged line after it, so a
//     rebase that shifts a file matches and the same lines inserted somewhere else do not.
//   - Where two regions of a file are textually identical between identical neighbours, this gate
//     cannot tell them apart, and it will ACCEPT a change it never compared. That is the dangerous
//     direction: a refusal sends someone to look, an acceptance ships. A reviewer who believes a
//     diff touches a duplicated region should compare it by hand, because this gate cannot.
//   - Two mutations of the comparison produce no failing case, and both are unobservable by
//     construction rather than untested. Sorting the runs cannot be observed because `git diff`
//     emits a file's runs in position order, so two diffs of one file cannot present the same runs in
//     a different order without their content differing; the property is guaranteed by the generator,
//     not by the comparison. Comparing the runs as a set rather than a list cannot be observed either,
//     because a duplicated run changes the count first, and the count is checked before the set could
//     collapse it; the count is the guard for multiplicity. Neither mutation is claimed as tested.
//   - A patch-id proves the content is the same, not that it landed in the same place. It hashes the
//     paths, the removed lines and the added lines with their context, and it drops the hunk
//     header's line numbers, so the same edit made at two positions in one file is one id whenever
//     the context around it matches. Measured here: a file of six identical four-line blocks, the
//     same line inserted after the second line of block two in one commit and of block four in
//     another, headers "@@ -4,6 +4,7 @@" and "@@ -12,6 +12,7 @@", and both diffs carry patch-id
//     41a9a640d9d81ca7b4cac321ab055b7b1f347e2d. So a replay that resolves a conflict by putting the
//     same lines in a different function passes this gate on a diff nobody read.
//   - It does not see the commit: not the message, the author, nor anything outside the diff. And it
//     cannot see that the replayed cut lands on a base that has since changed the lines around it,
//     so a cut that would revert someone else's landing still reads as an unchanged patch-id. The
//     file-scope check and the reviewer are what catch that, not this.
//
// On a cancelled run, which is the one state a reader most easily mistakes for a green: a cancelled
// run is neither red nor green. Nothing failed, so there is nothing to investigate; nothing passed,
// so it is no evidence. A CI claim in a verdict line therefore carries the run id and the state word
// as the run page prints it - `queued`, `in_progress`, `completed`, and for a completed run
// `success`, `failure`, `cancelled` or `skipped`. A line citing a cancelled run has cited no
// evidence: wait for a completed run on the same head and cite that, or write the line so it says CI
// did not complete and the verdict is on the code alone. Those are different claims and a body
// should not blur them. This is not a second gate - the ruleset already refuses a merge on a head
// whose required contexts are not successful - it is what makes the line checkable by the next
// reader instead of merely sounding checked. docs/WORKFLOW.md says the same under "What a verdict
// line carries".
//
// It fails closed on all of: no verdict line; a line that mentions Reviewed-by but does not
// parse as a verdict; a sha that is not among the commits this pull request would merge and
// is not the head's tree; a sha that is an older commit of it, which is a verdict on a tree
// that has since moved; a patch-id that is not the one the gate computes for this cut, or one it
// cannot compute at all; a verdict-shaped line indented four columns or more, which is a quotation;
// a fence that is never closed, which would otherwise swallow the rest of the body as silence;
// and its own inputs being unreadable. A line inside a fenced code block is not a verdict: a quoted
// example must not satisfy a check with no review behind it.
//
// Inputs, all required, none defaulted:
//   --body-file <path>      the pull request body, verbatim
//   --comments-file <path>  optional: the pull request's comments as GitHub's API returns them, a
//                           JSON array of objects carrying `author.login`, `authorAssociation` and
//                           `body`. Without it the gate reads the body alone and says so. With it, a
//                           comment counts only from the write set above, and a missing or
//                           unreadable file is a refusal rather than an empty list.
//   --head <sha>            the head commit as the merge will see it
//   --commits-file <path>   the PR's commits, one full 40-character sha per line
//   --head-tree <sha>       optional: the head commit's tree, so a verdict may name it
//   --base <sha>            the branch being merged into, so a patch-id verdict can be checked.
//                           Without it a patch-id verdict is refused rather than assumed
//
// Usage: node scripts/pr-verdict-gate.mjs --body-file b.txt --head <sha> --commits-file c.txt [--head-tree <sha>] [--base <sha>] [--comments-file comments.json]
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { acceptedComments, newestPerAuthor } from "./lib/review-comments.js";
import { REVIEW_LINE, indentColumns } from "./lib/body-shas.js";

const args = process.argv.slice(2);
const value = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const bodyFile = value("--body-file") ?? process.env.PR_BODY_FILE;
const head = (value("--head") ?? process.env.PR_HEAD_SHA ?? "").trim().toLowerCase();
const base = (value("--base") ?? process.env.PR_BASE_SHA ?? "").trim().toLowerCase();
const commitsFile = value("--commits-file") ?? process.env.PR_COMMITS_FILE;
const commentsFile = value("--comments-file") ?? process.env.PR_COMMENTS_FILE;

// A `::error::` line from a step becomes an annotation on the run, and that is the only place the
// checks list shows a reason: the red step says "verdict" and nothing else, so without this the
// sentence explaining it lives only in the log. It carries the reason and not the word FAILED,
// because the fact it states is a state rather than a fault - the gate is working and the pull
// request has not been signed for this head - and a red that reads "failed" invites the reading
// that something broke, which is how this check came to be treated as noise on an unsigned PR.
const annotation = (text) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

const fail = (reason, detail) => {
  console.error(`::error::${annotation(`pr verdict: ${reason}`)}`);
  console.error(`pr verdict: FAILED - ${reason}`);
  if (detail) console.error(detail);
  process.exit(1);
};

// A gate that was handed a line it cannot check has not found a defect in the cut: the fix is in the
// line. Exit 2 says so, the same shape as a check that cannot fetch the ref it was asked about, and
// it is deliberately not the exit a red gate uses - "cannot compare" and "does not match" send a
// reader to different places.
const stop = (reason, detail) => {
  console.error(`pr verdict: STOPPED - ${reason}`);
  if (detail) console.error(detail);
  process.exit(2);
};

if (!bodyFile || !commitsFile || !head) {
  fail(
    "inputs missing",
    "This gate needs the body, the head sha and the commit list. Without them it cannot tell whether anything was reviewed, so it does not pass."
  );
}
if (!/^[0-9a-f]{7,40}$/.test(head)) fail("the head sha given is not a sha", `got: ${JSON.stringify(head)}`);
if (base && !/^[0-9a-f]{7,40}$/.test(base)) fail("the base sha given is not a sha", `got: ${JSON.stringify(base)}`);

// The head's tree, so a verdict may name it. Given, or derived from the checkout this runs
// in; if neither, a verdict naming the tree simply cannot match, which is what the message
// says when it fails.
let headTree = (value("--head-tree") ?? process.env.PR_HEAD_TREE ?? "").trim().toLowerCase();
if (!headTree) {
  try {
    headTree = execFileSync("git", ["rev-parse", `${head}^{tree}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .toLowerCase();
  } catch {
    headTree = "";
  }
}
if (headTree && !/^[0-9a-f]{7,40}$/.test(headTree)) headTree = "";

// The cut's patch-id: the id of the diff from the merge base to the head, which is what a replay
// leaves alone. Computed here or not at all - a patch-id written in the body is a claim, and this
// gate is only worth the arithmetic it does itself. Lazy, because a body that names a commit or a
// tree needs no git at all.
let patchId = "";
let patchIdRange = "";
let patchIdProblem = "";
const cutPatchId = () => {
  if (patchId || patchIdProblem) return patchId;
  if (!base) {
    patchIdProblem = "no base was given, so the gate cannot tell which merge base the cut is measured from";
    return "";
  }
  const gitOut = (argv, input) =>
    execFileSync("git", argv, {
      encoding: "utf8",
      input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
  if (base === head) {
    // A rebase merge leaves the branch tip and the pull request head as the same commit, and a
    // gate that reads the base from the branch tip then asks what changed between a commit and
    // itself. The answer is nothing, and the verdict it refuses was correct: #1765's body parsed
    // on both lines and the gate still refused it at 13:43, because there was nothing to
    // recompute. Naming the cause here is what makes the next reader look at the base rather
    // than at the verdict.
    patchIdProblem = `the base and the head are the same commit (${head.slice(0, 8)}), so the diff from the merge base is empty by construction - this is what the branch tip looks like after a rebase merge, so the base has to be the one the pull request was based on, not the branch tip`;
    return "";
  }
  let mergeBase;
  try {
    mergeBase = gitOut(["merge-base", base, head]).trim();
  } catch (error) {
    patchIdProblem = `git merge-base ${base} ${head} failed: ${String((error && error.message) || error).split("\n")[0]}`;
    return "";
  }
  if (!mergeBase) {
    patchIdProblem = `git merge-base ${base} ${head} printed no merge base, so these commits share no history`;
    return "";
  }
  let diff;
  try {
    diff = gitOut(["diff", "--no-color", "--no-ext-diff", mergeBase, head]);
  } catch (error) {
    patchIdProblem = `git diff ${mergeBase} ${head} failed: ${String((error && error.message) || error).split("\n")[0]}`;
    return "";
  }
  if (!diff.trim()) {
    patchIdProblem = `the diff ${mergeBase}..${head} is empty, so there is no patch-id to compare`;
    return "";
  }
  try {
    const printed = gitOut(["patch-id", "--stable"], diff).trim();
    const first = (printed.split("\n")[0] ?? "").split(/\s+/)[0] ?? "";
    if (/^[0-9a-f]{40}$/.test(first) || /^[0-9a-f]{64}$/.test(first)) {
      patchId = first;
      patchIdRange = `${mergeBase}..${head}`;
    } else {
      patchIdProblem = "git patch-id printed nothing this could read";
    }
  } catch (error) {
    patchIdProblem = `git patch-id failed: ${String((error && error.message) || error).split("\n")[0]}`;
  }
  return patchId;
};

const gitText = (argv) =>
  execFileSync("git", argv, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
const blobAt = (sha, path) => {
  try {
    return String(gitText(["rev-parse", `${sha}:${path}`])).trim();
  } catch {
    return "";
  }
};

// The changed lines of a diff, per file, each one anchored to the unchanged code around it.
//
// A bare line cannot say where it sits: the same insertion in two different functions is the same
// text, and a patch-id hashes it to the same id, which is why an id is not evidence that anybody read
// this diff. A line number can say where it sits but it moves whenever anything above it moves, so a
// replay that shifts a file by forty lines would be refused for nothing. The anchor is the middle:
// for each changed line, the nearest unchanged non-blank line before it and the nearest unchanged
// non-blank line after it, taken from the file as it stands on each side. A shift carries both
// anchors with it and still matches; an insertion into a different block carries different anchors
// and does not.
const diffParts = (from, to) => {
  let raw;
  try {
    raw = String(gitText(["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U3", from, to]));
  } catch {
    return null;
  }
  // Path -> one entry per run of changed lines: the unchanged non-blank line before the run, the
  // run's own lines, and the unchanged non-blank line after it. One entry for the whole run, not one
  // per line: every line inside a run has the same neighbours, so a per-line anchor would give a
  // three-line edit the same three positions and two different blocks between similar surroundings
  // would read alike. The block's boundaries are what tell them apart.
  const files = new Map();
  let path = null;
  let before = "";
  let run = [];
  const closed = [];
  const closeRun = () => {
    if (!path || !files.has(path) || run.length === 0) {
      run = [];
      return;
    }
    files.get(path).push({ before, lines: [...run], after: "" });
    closed.push(files.get(path)[files.get(path).length - 1]);
    run = [];
  };
  for (const line of raw.split("\n")) {
    if (line.startsWith("--- ")) {
      const named = line.slice(4).trim();
      if (named !== "/dev/null") path = named.replace(/^a\//, "");
      before = "";
      run = [];
      continue;
    }
    if (line.startsWith("+++ ")) {
      const named = line.slice(4).trim();
      if (named !== "/dev/null") path = named.replace(/^b\//, "");
      if (path && !files.has(path)) files.set(path, []);
      before = "";
      run = [];
      continue;
    }
    if (line.startsWith("@@") || line.startsWith("diff --git") || line.startsWith("index ")) {
      closeRun();
      continue;
    }
    if (!path || !files.has(path)) continue;
    if (line.startsWith("+") || line.startsWith("-")) {
      run.push(line);
      continue;
    }
    if (!line.startsWith(" ")) continue;
    const text = line.slice(1);
    if (run.length > 0) {
      // This unchanged line closes the run, and it is the run's after-anchor.
      if (path && files.has(path)) {
        files.get(path).push({ before, lines: [...run], after: text });
        closed.push(files.get(path)[files.get(path).length - 1]);
      }
      run = [];
      if (text.trim() !== "") before = text;
      continue;
    }
    if (text.trim() !== "") before = text;
  }
  closeRun();
  return files;
};

/**
 * Whether the diff being merged is the diff a verdict line describes is the diff a verdict line describes.
 *
 * Four questions, in this order, and the patch-id is not one of them. A patch-id hashes the paths
 * and the changed lines and drops the hunk header, so two insertions in different functions of one
 * file are one id - the header measures it - and an id that matches is therefore not evidence that
 * anybody read this diff. The id is compared on its own, as the header says, and that comparison is
 * the weaker of the two identities: it is what a line gets when it names no range, and this function
 * is what a line gets when it names one.
 */
const sameChange = (signedBase, signedHead, landingBase, landingHead) => {
  const signed = diffParts(signedBase, signedHead);
  const landing = diffParts(landingBase, landingHead);
  if (!signed || !landing) return { same: false, why: "one of the two diffs could not be read" };
  const one = [...signed.keys()].sort();
  const two = [...landing.keys()].sort();
  if (one.length !== two.length || one.some((path, index) => path !== two[index])) {
    return {
      same: false,
      why: `the file sets differ: signed ${one.join(", ") || "(none)"} against landing ${two.join(", ") || "(none)"}`,
    };
  }
  for (const path of one) {
    const a = signed.get(path);
    const b = landing.get(path);
    const sameRun = (x, y) =>
      x.before === y.before &&
      x.after === y.after &&
      x.lines.length === y.lines.length &&
      x.lines.every((line, index) => line === y.lines[index]);
    if (a.length !== b.length || a.some((run, index) => !sameRun(run, b[index]))) {
      return { same: false, why: `the changed lines in ${path} differ, in order or in the code they sit beside` };
    }
  }
  if (landingBase === signedBase) {
    for (const path of one) {
      const a = blobAt(signedHead, path);
      const b = blobAt(landingHead, path);
      if (!a || !b || a !== b) return { same: false, why: `${path} is a different blob from the one signed` };
    }
  }
  return { same: true, why: "" };
};

// What a verdict line says it read: the head it names and the base it names. A `range` is the same
// pair spelled as one value. No base means the signed diff cannot be reconstructed at all - the
// commit's parent is the change of one commit, and the merge base moves whenever the branch does, so
// either answer would be this gate guessing at which two trees the reviewer looked at.
const signedRangeOf = (review) => {
  const fields = review.fields ?? [];
  const headField = fields.find((field) => field.field === "head");
  const baseField = fields.find((field) => field.field === "base") ?? fields.find((field) => field.field === "merge-base");
  const rangeField = fields.find((field) => field.field === "range");
  const headSha = headField ? headField.sha : rangeField ? rangeField.sha.split("..").pop() : "";
  const baseSha = baseField ? baseField.sha : rangeField ? rangeField.sha.split("..")[0] : "";
  if (!headSha || !baseSha) return null;
  return { base: baseSha, head: headSha };
};

let body;
try {
  body = readFileSync(bodyFile, "utf8");
} catch (error) {
  fail("the body could not be read", String(error && error.message));
}
let commits;
try {
  commits = readFileSync(commitsFile, "utf8")
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
} catch (error) {
  fail("the commit list could not be read", String(error && error.message));
}
// A commits file this gate cannot read is not a pass. Until this, the lines were taken as commits
// with no shape asked of them: a JSON array became one "commit" that matched nothing, the identity
// rule found nothing to check, and the run answered OK with no label checked - the landing hand hit
// exactly that at 23:05 on 31 Dec and read the OK line as a pass. The shape is one full sha per line,
// which is what the flag's own help says; anything else is refused here, naming what it found.
const commitsAsGiven = commits;
const readableCommits = commits.filter((line) => /^[0-9a-f]{40}$/.test(line));
if (readableCommits.length === 0 && commitsAsGiven.length > 0) {
  fail(
    "the commits file named no commit this gate could read",
    `Read ${commitsAsGiven.length} line(s) from it and none is a full 40-character sha. The first is ${JSON.stringify(commitsAsGiven[0]).slice(0, 160)}.` +
      "\nThe file is one full sha per line, which is what `--commits-file` documents. An input this gate cannot read is not a pass: a JSON array, a short sha or a header line leaves the identity rule with nothing to check, and a run that checked no labels must not read as one that did."
  );
}

// One unreadable line among readable ones is the same defect in a quieter form, and it is the shape a
// person actually produces: `git log --oneline` pasted beside a full sha, or a short sha typed by hand.
// The line was dropped, so the run judged fewer commits than the file named and said so nowhere - the
// count a reader sees is of commits this checkout lacks, not of lines the gate could not read.
//
// Refused rather than reported in the OK line, and the difference is who can fix it. A malformed line
// is an input the caller can correct in one edit; a commit this checkout does not have is a shallow
// clone the caller cannot correct, and that one keeps its note in the OK line. A note on a green run
// is still a green run, and the row this closes exists because notes are skimmed.
const unreadableLines = commitsAsGiven
  .map((line, at) => ({ line, at }))
  .filter(({ line }) => !/^[0-9a-f]{40}$/.test(line));
if (unreadableLines.length > 0) {
  const first = unreadableLines[0];
  fail(
    "the commits file has a line this gate cannot read",
    `Line ${first.at + 1} of ${commitsAsGiven.length} is ${JSON.stringify(first.line).slice(0, 160)}, which is not a full 40-character sha; ${unreadableLines.length} of the ${commitsAsGiven.length} line(s) could not be read, so a pass here would answer about ${readableCommits.length} of them.` +
      "\nThe file is one full sha per line, which is what `--commits-file` documents. A dropped line is a commit this run does not judge, and the count in the OK line is of commits this checkout lacks rather than of lines the gate could not read.",
  );
}
commits = readableCommits;

// A review line names a reviewer and then one or more fields, in any order and separated by commas
// or by nothing but spaces: `head`, `tree`, `patch-id`, and the three that identify a range and are
// accepted and ignored - `base`, `merge-base`, `range`. The separator between the reviewer's name and
// the first field is not part of the name: a comma, a semicolon, a dash, a colon, a pipe, a slash, a
// plus or a full stop all end it, because a name that keeps the character is a different name and the
// count is made of names (rows 4345 and 4358). Two labels are one lane when their words are: the
// dedupe and the identity rule both compare `laneKey`, which lowercases, reads `&` and `+` as `and`,
// splits on everything that is not a letter or a digit and drops the `and` tokens. A line is a signature when at least one of
// `head`, `tree`, `patch-id` is on it; a line carrying only range fields is refused by name below
// rather than counted, because a base is not something this gate can match a cut against.
//
// One field per line was the old grammar, and it made every lane write two lines to say what it
// meant - which is how one reviewer came to count as two signatures. See the dedupe below.
// A `range` names two commits, so its value is `A..B` (or `A...B`); every other field names one.
const VERDICT_FIELDS = /\b(head|tree|patch[- ]?id|base|merge[- ]?base|range)\s+([0-9a-fA-F]{7,64}(?:\.\.[.]?[0-9a-fA-F]{7,64})?)\b/gi;

/** One review line, or null when the line is not one. */
const parseReviewLine = (line) => {
  const head = REVIEW_LINE.exec(line);
  if (!head) return null;
  const kind = head[1].toLowerCase() === "reviewed-by" ? "verdict" : "refusal";
  let tail = head[2];
  // A refusal may carry the reviewer's reason in a trailing parenthetical, and it is the part a
  // person acts on: stripped here, kept as the reason.
  let reason = "";
  const trailing = /\s*\(([^()]*)\)\s*$/.exec(tail);
  if (trailing) {
    reason = trailing[1].trim();
    tail = tail.slice(0, trailing.index);
  }
  // A refusal may say what it is about: `for: diff` or `for: subject`. Read before the field walk,
  // because its value is a word rather than a sha and the walk accepts nothing but commas and
  // whitespace between fields - left in, the line would read as unreadable.
  let forField = "";
  let badFor = "";
  //
  // The value is read to the end of the line rather than as one word. `for:` invites a sentence - every
  // lane writes `for: the money path is not covered` - and reading one word of it left the rest in the
  // tail, where the field walk then refused the whole line as unreadable. A value that is exactly
  // `diff` or `subject` is the field, and it keeps whatever follows it (`for: diff, patch-id <id>` is
  // still a line with fields); anything else is prose, and takes the rest of the line with it.
  const forMatch = /\bfor\s*:\s*(.*)$/i.exec(tail);
  if (forMatch) {
    const rest = forMatch[1].trim();
    const word = /^([A-Za-z-]+)\s*(?:,([\s\S]*))?$/.exec(rest);
    const spelled = word ? word[1].toLowerCase() : "";
    if (word && (spelled === "diff" || spelled === "subject")) {
      forField = spelled;
      tail = `${tail.slice(0, forMatch.index)} ${word[2] || ""}`;
    } else {
      badFor = rest;
      tail = tail.slice(0, forMatch.index);
    }
  }
  // An unreadable value no longer ends the walk. It used to: the line was refused whole, before any
  // supersession logic ran, so a `for:` that said something else made a pull unlandable - #3051 sat at
  // 9c02d88b with three valid signatures on it because two earlier refusals carried a prose `for:`,
  // and both of those named patch-ids that cut does not carry. The walk continues so the identifier
  // can be named in the log, and the line is returned as itself with the value recorded: what the
  // value disqualifies depends on the kind, which the caller decides.
  VERDICT_FIELDS.lastIndex = 0;
  const first = VERDICT_FIELDS.exec(tail);
  if (!first) return { kind, bad: true, raw: line, badFor };
  // The name is everything before the first field, with the separator between them taken off - and a
  // separator is not only a comma. `lane-a; head <sha>` and `lane-a, head <sha>` are one reviewer;
  // until this trimmed only `[,\s]+`, a semicolon, a dash, a colon, a pipe, a slash or a plus
  // survived into the label, the dedupe read one lane as two, and a cut passed on a count it did not
  // have (row 4345). The count is made of label text, which is why the label is what is normalised.
  // The dash sits last in the class, where it is a literal: escaped in the middle it held back a range
  // from `+` to the en dash, and a range there would trim letters and digits off the end of a name -
  // `reviewer 2` would become `reviewer` and share its key with a different lane.
  const reviewer = tail.slice(0, first.index).replace(/[\s,;:|+/–—.-]+$/, "").trim();
  if (!reviewer) return { kind, bad: true, raw: line, badFor };
  const fields = [];
  // The first field's preceding text is the reviewer's name, which is why the walk starts at it
  // rather than at zero: everything between two fields must be a comma or whitespace, and everything
  // before the first one is the name.
  let cursor = first.index;
  let match = first;
  while (match) {
    const between = tail.slice(cursor, match.index).replace(/[,\s]+/g, "");
    // Anything between two field pairs that is not a comma or whitespace makes this a line this
    // gate cannot read, and an unreadable line is not a signature.
    if (between !== "") return { kind, bad: true, raw: line, badFor, separator: between };
    const spelled = match[1].toLowerCase();
    const field = /^patch/.test(spelled) ? "patch-id" : /^merge/.test(spelled) ? "merge-base" : spelled;
    fields.push({ field, sha: match[2].toLowerCase() });
    cursor = match.index + match[0].length;
    match = VERDICT_FIELDS.exec(tail);
  }
  const residue = tail.slice(cursor).replace(/[,\s]+/g, "");
  if (residue !== "") return { kind, bad: true, raw: line, badFor, separator: residue };
  // A readable line whose `for:` is prose is still a readable line, returned as itself with the value
  // recorded. What the value disqualifies depends on the kind: a signature makes a coverage claim and
  // this one says nothing about what it covers, while a refusal makes no such claim at all, so its
  // `for:` value is irrelevant to whether it blocks.
  if (badFor) return { kind, reviewer, fields, reason, forField: "", proseFor: badFor };
  return { kind, reviewer, fields, reason, forField };
};

/** The fields that can identify what a reviewer read. A base is not one of them. */
const IDENTIFYING = new Set(["head", "tree", "patch-id"]);
// A signature has to name the commit it reviewed, and a prefix is not a name. Until this was pinned,
// the head match accepted `head.startsWith(sha)`, so a line quoting nine characters -
// `head 1cd91dcbc` - counted as a verdict on the head being merged: every commit sharing that prefix
// would have passed, and the OK sentence quietly changed shape to the weaker one, because a head
// that matches by prefix is not a head that was compared. Forty characters is the shortest string
// that identifies a commit here, so that is the requirement, for the head and for the tree. A base
// stays prefixable: the gate resolves it and replays the diff, so the comparison does the work there
// rather than the string.
const isFullSha = (sha) => /^[0-9a-f]{40}$/.test(sha);
// A refusal is the other half of a review, and until this existed the gate had no concept of one:
// it recomputed a patch-id and passed on a single signature. Tonight that meant four refusals
// reached the merge lane as messages and none reached a pull request body, so nothing downstream
// could see an objection. A refusal names what it refuses with the same three fields a verdict
// names what it approves, and it blocks that thing whatever signatures sit beside it.
// A refusal carries a reason, and the reason is the point of it: every refusal written tonight named
// the defect in a trailing parenthetical, and a pattern anchored on the id alone read every one of
// them as no refusal at all - the gate saw a signature beside a refusal and no refusal. The clause is
// allowed here and only here; a signature with a clause after it is a signature with a reservation
// attached, which is not what "Reviewed-by" says.
/**
 * The key two spellings of one lane share (rows 4345 and 4358).
 *
 * The count is made of label text, and a lane's name arrives here the way a person typed it:
 * `Doe, John` and `Doe,John`, `third independent reviewer` and `third  independent reviewer`,
 * `non-money lane` and `non money lane`, `independent reviewer, second line, non-money lane` and the
 * same words with the first comma dropped - each pair is one lane, and each pair was two reviewers
 * while the comparison was the string. The order matters and is the rule: lowercase, take a
 * parenthetical out, split on everything that is not a letter or a digit, drop every token that is
 * exactly `and`, join what is left. The split alone makes `&`, `+` and the word `and` one key - a
 * symbol becomes a boundary and the word becomes a token that is dropped - so no mapping from a
 * symbol to the word is needed, and adding one would be a step that changes nothing. The drop is on
 * the token, not on the substring: `Sand` is one token and stays. A name is its words, so two
 * genuinely different lanes cannot share a key, and the only error left is a lane that writes
 * different words for itself, which no normalisation can see.
 */
const laneKey = (reviewer) =>
  reviewer
    // A MARK IS NOT A DIFFERENT NAME (row 4366). NFKD decomposes a composed character into its base and
    // its combining marks, the marks are dropped, and NFKC recomposes what is left - so `مُحَمَّد` and
    // `محمد` are one key, `José` and `Jose` are one key, and an author cannot sign their own pull by
    // typing their own name with a diacritic. Without this the exact keys made that hole wider, not
    // narrower: on the old ASCII key every non-Latin name shared the empty key and the identity rule
    // refused all of them by accident.
    .normalize("NFD")
    // MARKS AND INVISIBLE CHARACTERS BOTH COME OUT, and the second half is a hole the first left. A
    // soft hyphen (U+00AD) or a zero-width space (U+200B) inside a name is category `Cf`, not `Mn`, so
    // dropping only the marks left it in the string - and the split below turns it into a token
    // boundary instead of removing it, so `Jo<U+00AD>sé` keyed as two tokens and read as a second
    // reviewer beside the author it is. A character a fold can drop exactly as it drops a mark is a
    // missing case, not an information limit: the string says who it is and the key has to hear it.
    // THE FILLER CHARACTERS COME OUT TOO (row 4366). U+3164 HANGUL FILLER, U+115F HANGUL CHOSEONG
    // FILLER and U+2800 BRAILLE PATTERN BLANK are not marks and not `Cf`, so the two classes above left
    // them in the string and the split turned each into a token boundary - the same hole one alphabet
    // over, and each of them lands an author's own name as a second signature. They are listed by code
    // point rather than by class because each is the only member of its category that renders as
    // nothing: a wider class would swallow letters that carry meaning.
    .replace(/[\p{M}\p{Cf}\u3164\u115F\u2800]+/gu, "")
    .normalize("NFKC")
    .toLowerCase()
    // A parenthetical is a note about the line - the gate reads one as a reservation on a signature
    // and as the reason on a refusal - and it is not part of the name. `gate fixture (second)` is the
    // author with a note beside it, and `lane-a (second line)` and `lane-a` are one lane with two
    // notes, so the note comes out of the key rather than into it.
    .replace(/\([^()]*\)/g, " ")
    // Letters and digits in any script, not `a-z0-9` (row 4359). A lane may be named in a script this
    // file has never seen: with an ASCII class an Arabic, Greek or accented name splits into no tokens
    // at all, so every such name shares the empty key - two lanes read as one, or a name read as no
    // name. `\p{L}` and `\p{N}` are the same rule the ASCII class was reaching for, said in the
    // alphabet the repository actually carries.
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token && token !== "and")
    .join(" ");

const REFUSAL = /^\s*refused-by\s*:\s*(.+?)\s*,?\s*(head|tree|patch[- ]?id)\s+([0-9a-fA-F]{7,64})(?:\s*\((.*)\))?\s*$/i;
// The companion line that answers a refusal about a head or a diff this pull no longer carries:
// `Superseded: patch-id <id>` or `Superseded: head <sha>`, naming the thing the refusal named. It is
// its own label rather than a clause on the refusal, because a refusal is the reviewer's line and the
// clearing is the cut's answer to it - two facts, written by two people, and a gate that read one as
// the other could not tell an objection that was answered from one that was dropped.
const SUPERSEDED = /^\s*superseded\s*:\s*(head|tree|patch[- ]?id)\s+([0-9a-fA-F]{7,64})\s*$/i;
// Four columns is a quotation: an indented code block, a list continuation, a nested quote. Measured
// in columns the way markdown measures them - a space is one, a tab advances to the next multiple of
// four - because counting whitespace characters reads " \t" and "  \t" as two and three characters
// while the page renders both as code. One rule then covers all three shapes, where the fence rule
// only knew ``` and ~~~.
// `indentColumns` and the line's own shape come from scripts/lib/body-shas.js: one definition, used
// here, by `verdictLines` there, and by the selection in review-comments.js. Three rules in three
// places is how a line came to be a signature to one reader and invisible to another.
const verdicts = [];
const refusals = [];
const superseded = [];
const unreadableRefusals = [];
const indented = [];
const unreadable = [];
const proseForLines = [];
const rangeOnly = [];
let mentions = 0;
// A fence left open is per source, not per run: a comment that ends mid-quotation says nothing about
// the body beside it, and reporting it as "the body's fence" would send a reader to the wrong text.
const unclosedFences = [];
// One source at a time: the body, then each accepted comment. A fence opened in one source must not
// swallow the next, which is why this is a function called per text rather than one concatenation.
const readReviewLines = (text, source = "the body", origin = null) => {
  let inFence = false;
    for (const line of text.split("\n")) {
    // A fenced block is a quotation, not a verdict. An example copied into a body must not
    // satisfy the check - that is the case a reviewer found passing with no review behind it.
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // A refusal is a line about a review, so it counts here too: counting only "Reviewed-by" made a
    // body whose only review line was a refusal report zero mentions and print "nothing in the body
    // says who reviewed which head", which is the opposite of what the body said.
    // Only a line that STARTS with the label is an attempt at a signature. A sentence or a path that
    // merely contains the words is not one, and counting it made a body naming
    // `refused-by-two-writers.spec.ts` report a signature it never wrote - a false malformed-signature
    // report on a required check, which sends a reader looking for a line that is not missing. The
    // anchor is the one `parseReviewLine` uses, so the count and the parse cannot disagree about what
    // an attempt is.
    // A quotation is not a clearing either: an indented or fenced `Superseded:` line is somebody's
    // example, and reading it as the cut's answer would let a body clear a refusal it never addressed.
    const supersededLine = SUPERSEDED.exec(line);
    if (supersededLine && indentColumns(line) < 4) {
      const spelled = supersededLine[1].toLowerCase();
      superseded.push({ field: /^patch/.test(spelled) ? "patch-id" : spelled, sha: supersededLine[2].toLowerCase() });
      continue;
    }
    if (/^\s*(reviewed-by|refused-by)\s*:/i.test(line)) mentions += 1;
    const parsed = parseReviewLine(line);
    if (!parsed) continue;
    if (indentColumns(line) >= 4) {
      indented.push(line.trim());
      continue;
    }
    if (parsed.bad) {
      // A line that did not parse at all and also carries a prose `for:`: named here, and still an
      // unreadable line, so the branches below decide it - a refusal that names nothing is refused by
      // name rather than quietly dropped.
      if (parsed.badFor) proseForLines.push({ ...parsed, proseFor: parsed.badFor, raw: line.trim(), source });
      // A refusal that parses to nothing is the same drop as a refusal about a head nobody carries, and
      // it is the easiest one to write by accident: the label and a name, and no field. It cannot be
      // cleared, because a clearing names the thing the refusal named and this one names nothing, so it
      // is collected here and answered by writing the field rather than by a `Superseded:` line.
      if (/^\s*refused-by\s*:/i.test(line)) unreadableRefusals.push(line.trim());
      unreadable.push({ line: line.trim(), separator: parsed.separator ?? "" });
      continue;
    }
    // A readable line whose `for:` is prose. A signature is disqualified from counting, because it makes
    // a coverage claim and says nothing about what it covers; a refusal is not disqualified, because a
    // refusal does not claim coverage in the first place and its `for:` value is irrelevant to whether
    // it blocks. The log below names the two facts differently for that reason.
    if (parsed.proseFor) {
      proseForLines.push({ ...parsed, raw: line.trim(), source });
      if (parsed.kind === "verdict") continue;
    }
    if (!parsed.fields.some((field) => IDENTIFYING.has(field.field))) {
      // A line that names only a base, a merge-base or a range identifies a comparison, not the thing
      // that was read, so it is refused by name rather than silently counted as nothing.
      rangeOnly.push(parsed);
      continue;
    }
    if (parsed.kind === "refusal") refusals.push(parsed);
    else verdicts.push({ ...parsed, source, origin });
  }
  if (inFence) unclosedFences.push(source);
};
// Which comment each verdict line came from, so the two comparisons below can read only the newest
// line a reviewer has written. The body has no id and no order against the comments, so its own lines
// are read as they always were.
const commentOrigins = [];
readReviewLines(body);

// The comments, when the caller hands them over. No file is the body-only reading this gate did
// before comments existed, and the pass line says which it was rather than leaving a reader to
// assume the comments were read and found empty.
// The comments, through the same reader `check-body-shas` uses: the write set and the payload shape
// are one question, and two copies of them is how the two gates come to disagree about which
// comments are review lines. See scripts/lib/review-comments.js.
let commentsRead = 0;
let commentsSkipped = 0;
if (commentsFile) {
  let rawComments;
  try {
    rawComments = JSON.parse(readFileSync(commentsFile, "utf8"));
  } catch (error) {
    fail(
      "the comments could not be read",
      `${String(error && error.message)}\nThe workflow passes the pull request's comments as JSON. A gate that read an unreadable file as "no comments" would refuse a pull a reviewer had signed in a comment, which is the defect this input exists to remove.`
    );
  }
  const comments = acceptedComments(rawComments);
  if (!comments) {
    fail(
      "the comments file is not a list of comments",
      `got: ${JSON.stringify(rawComments).slice(0, 200)}\nThe file is what \`gh pr view --json comments\` answers: an array (or an object with a \`comments\` array) of objects carrying \`author.login\`, \`authorAssociation\` and \`body\`.`
    );
  }
  commentsRead = comments.accepted.length;
  commentsSkipped = comments.skipped;
  for (const comment of comments.accepted) {
    const before = verdicts.length;
    readReviewLines(
      comment.body,
      comment.id === null || comment.id === undefined ? `a comment by ${comment.who}` : `comment ${comment.id} by ${comment.who}`,
      { id: comment.id, key: comment.key, who: comment.who }
    );
    // Only a comment that carried a verdict line takes part in the ordering. A later prose comment
    // from the same reviewer must not make their last signature look superseded.
    // createdAt travels with the origin: the ordering falls back to it when the ids are node id
    // strings, and an origin without it has nothing to order by - measured here, where dropping it
    // made the reversed gh-shaped payload pick the last line in the array instead of the newest.
    if (verdicts.length > before) commentOrigins.push({ id: comment.id, key: comment.key, who: comment.who, createdAt: comment.createdAt });
  }
}

// A superseded line keeps its shape, its shas and every other rule; it loses the two comparisons that
// are about which cut the reviewer is standing behind now - whether its head resolves, and whether its
// patch-id is the diff being merged. Newest is by comment id and per reviewer (`newestPerAuthor`, which
// says why), and the newest line still fails on either: a dead head or a stale pid on the line a
// reviewer is standing behind is exactly what those rules exist to catch.
const currentCommentIds = newestPerAuthor(commentOrigins);
const isCurrentLine = (review) => !review.origin || currentCommentIds.has(review.origin.key);

if (rangeOnly.length > 0) {
  fail(
    "a review line names only a base or a range",
    rangeOnly.map((v) => `Line: ${v.reviewer}: ${v.fields.map((f) => `${f.field} ${f.sha}`).join(", ")}`).join("\n") +
      "\nA line has to name the head, its tree, or the cut's patch-id - the things this gate can match against what is being merged. A base or a merge-base says what the diff was taken against, which is context and not the thing that was read."
  );
}

// The shape rule, named: a head, a tree or a base shorter than forty characters is refused as itself,
// before any comparison, so a reader is told the token is short rather than told it names nothing.
//
// The base is read through `signedRangeOf`, which is the one place a line's base is extracted - a
// `base:` field, a `merge-base:` field and the left half of a `range:` all arrive here as one value,
// so one rule covers the three spellings rather than three call sites covering one each.
const shortShas = [...verdicts, ...refusals].flatMap((review) => {
  const fields = (review.fields ?? [])
    .filter((field) => (field.field === "head" || field.field === "tree") && !isFullSha(field.sha))
    .map((field) => ({ ...field, reviewer: review.reviewer }));
  const range = signedRangeOf(review);
  if (range && !isFullSha(range.base)) fields.push({ field: "base", sha: range.base, reviewer: review.reviewer });
  return fields;
});
if (shortShas.length > 0) {
  fail(
    "a verdict line names a sha that is not forty characters",
    shortShas.map((field) => `Line: ${field.reviewer}: ${field.field} ${field.sha} (${field.sha.length} characters)`).join("\n") +
      "\nA head, a tree and a base are forty hexadecimal characters, lowercase, as git prints them. A shorter string is a prefix, and a prefix names more than one commit: a nine-character head passed this gate until 2026-12-26, because the match ran `head.startsWith(sha)`. The base was left out of this rule on the argument that the gate resolves it and replays the diff rather than comparing the string. That argument was wrong twice over: a base the gate cannot resolve answers `one of the two diffs could not be read`, which is the same answer as a diff that differs, and the line is then counted on its head and passes; and the field that names nothing is dropped in silence by the stale loop, whose question is whether it names something."
  );
}

// A forty-character base this checkout cannot resolve is a line the gate cannot check, not a line
// that is wrong. The distinction is the one `stop` exists for: the base is what the diff a reviewer
// read was taken against, and the gate resolves it to replay that diff, so a token that names no
// commit here is unverifiable rather than different. The workflow fetches the recorded base by sha
// and checks out at full depth, so an ancestor of it is present; a base outside that set is a line
// whose evidence this run does not have, and the fix is to fetch it or to re-sign against one it can
// see - not to red the cut as though its content had moved.
const unresolvedBases = [...verdicts, ...refusals].flatMap((review) => {
  const range = signedRangeOf(review);
  if (!range || !isFullSha(range.base)) return [];
  try {
    execFileSync("git", ["cat-file", "-e", `${range.base}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] });
    return [];
  } catch {
    return [{ reviewer: review.reviewer, sha: range.base }];
  }
});
if (unresolvedBases.length > 0) {
  stop(
    "a verdict line names a base this checkout does not have",
    unresolvedBases.map((entry) => `Line: ${entry.reviewer}: base ${entry.sha}`).join("\n") +
      "\nThe base names no commit in this clone, so the diff it describes cannot be replayed and this gate cannot check the line. Fetch the commit, or re-sign against a base the pull request can see. This is not a finding about the cut: the content may be exactly what was reviewed."
  );
}


// A `for:` this cannot read is still not the same as no `for:` - the absent field means `for: diff`,
// and reading an unknown word as that default is how a refusal about a subject becomes a refusal
// about content that has since moved. What the value does is narrower than it used to be, and it
// depends on the kind of line, which is why each is named with its kind here.
//
// It used to fail the pull outright, and this list is collected before any supersession logic runs -
// so a line about a patch-id the cut does not carry could stop a pull whose own signatures were all
// valid. #3051 sat at 9c02d88b with three valid signatures on it for exactly that.
//
// It runs here, after the comments payload has been validated, and that order is deliberate: a
// payload that is not a list stops the run before any line is named, because a body this gate could
// not read is not a body whose lines mean anything. Naming lines from a payload it then refuses would
// send a reader to text the gate never accepted.
if (proseForLines.length > 0) {
  console.error(`pr verdict: ${proseForLines.length} line(s) carry a \`for:\` this gate cannot read:`);
  for (const entry of proseForLines) {
    const named = entry.fields || [];
    const firstOf = (...kinds) => {
      const hit = named.find((field) => kinds.includes(field.field));
      return hit ? `${hit.field} ${hit.sha}` : "";
    };
    const who = entry.reviewer || "(no reviewer read)";
    const where = entry.source && entry.source !== "the body" ? ` [${entry.source}]` : "";
    // A patch-id is what a refusal usually carries; a signature names a head or a range, so the
    // fallback is the identifier the line does have rather than an empty column. The empty string is
    // the miss value on purpose - a placeholder would short-circuit the chain and print it for a line
    // that names a head.
    const about = firstOf("patch-id") || firstOf("head") || firstOf("tree") || "(no field read)";
    if (entry.kind === "verdict") {
      console.error(`  signature not counted${where}: Reviewed-by: ${who}, ${about}, for: ${entry.proseFor}`);
    } else {
      console.error(`  refusal recorded, and it still blocks until superseded${where}: Refused-by: ${who}, ${about}, for: ${entry.proseFor}`);
    }
  }
  console.error(
    "A signature makes a coverage claim, so one whose `for:` names nothing this gate reads is not counted. A refusal makes no such claim: it blocks while the thing it names is the thing being merged, and a `Superseded:` line for that thing is what clears it."
  );
}

// `for:` is a refusal's word for what it objects to, and a signature carrying one is a signature with
// a reservation attached. This gate admits a trailing parenthetical on a `Reviewed-by:` line - it is
// read as a note and the line still signs - so this is a new rule rather than an inherited one, and
// it is deliberately narrower than that: a condition is not a note. A reviewer who objects writes
// `Refused-by:`, which carries the reason in the clause it already has.
const verdictsWithFor = verdicts.filter((review) => review.forField);
if (verdictsWithFor.length > 0) {
  fail(
    "a verdict line carries `for:`, which is a field of a refusal",
    verdictsWithFor.map((review) => `Line: ${review.reviewer}: ${review.fields.map((field) => `${field.field} ${field.sha}`).join(", ")}, for: ${review.forField}`).join("\n") +
      "\n`Reviewed-by:` says a reviewer read this and signed it. If the reviewer objects, the line is `Refused-by:` and carries `for: diff` or `for: subject`; a signature does not carry a condition."
  );
}

if (verdicts.length === 0) {
  if (unclosedFences.length > 0) {
    fail(
      `a code fence in ${unclosedFences[0]} is never closed`,
      "Everything after an unclosed ``` or ~~~ reads as a quotation, so a verdict line below it is not a signature this can see. Close the fence, or move the verdict above it, and this check will read it."
    );
  }
  if (indented.length > 0) {
    fail(
      "the verdict line is indented, so it reads as a quotation",
      indented.map((line) => `Line: ${line}`).join("\n") +
        "\nA verdict line must not be indented: it starts at the left margin. Four spaces or more is a code block, a list continuation or a nested quote, and this gate cannot tell that from a quoted example - so it does not count as a signature. Move the line to column zero and this check will read it."
    );
  }
  if (unreadable.length > 0) {
    // A line that starts with the label and carries nothing this gate can read. It is not silence,
    // and the line is printed so a reader can find it: the generic sentence below would tell someone
    // their signature is missing while it is sitting in the body, unreadable, one field away.
    fail(
      "a verdict line starts with the label and carries nothing this gate can read",
      unreadable
        .map((entry) => `Line: ${entry.line}${entry.separator ? ` - the fields are separated by ${JSON.stringify(entry.separator)}` : ""}`)
        .join("\n") +
        "\nA verdict line reads `Reviewed-by: <name>, head <sha>` - the label, the reviewer, then at least one of head, tree or patch-id with a sha after it. The line above starts with the label and names no field this gate can parse, so it is not a signature; fix it or remove it." +
        (unreadable.some((entry) => entry.separator)
          ? " The separator is named above because it is the usual cause: a line whose fields are separated by something this gate does not read is a line one character away from parsing."
          : "")
    );
  }
  fail(
    commentsFile
      ? "no verdict line in the pull request body or in a comment from the write set"
      : "no verdict line in the pull request body",
    (commentsFile
      ? `Read the body and ${commentsRead} comment(s) whose author is in the write set (OWNER, MEMBER, COLLABORATOR)${commentsSkipped > 0 ? `; ${commentsSkipped} comment(s) skipped as outside it` : ""}. `
      : "") +
      (mentions > 0
      ? `The body mentions "Reviewed-by" on ${mentions} line(s) outside code blocks, but none reads "Reviewed-by: <name>, head <sha>", so none of them is a verdict this can check.`
      : 'Nothing in the body says who reviewed which head. The body needs a line "Reviewed-by: <agent or name>, head <sha>" naming the head being merged (its commit, or that commit\'s tree), and a reviewer may post it as a comment instead.')
  );
}

const inCommits = (sha) => commits.some((c) => c === sha || c.startsWith(sha) || sha.startsWith(c));
const namesHead = (sha) => isFullSha(sha) && head === sha;
const namesHeadTree = (sha) => Boolean(headTree) && isFullSha(sha) && headTree === sha;

const fieldOf = (review, name) => review.fields.find((field) => field.field === name);
const namesPatchId = (sha) => Boolean(cutPatchId()) && sha === cutPatchId();

// What a refusal is about. Absent reads as `for: diff`, which is what this gate did before the field
// existed: every refusal already written keeps its meaning and nothing needs retrofitting.
const forOf = (review) => review.forField || "diff";

// The subject of a commit, read rather than inferred. `for: subject` is only checkable against the
// message of the commit the reviewer named, which is why a line that names none stops below rather
// than passing.
const subjectAt = (sha) => {
  try {
    return String(gitText(["log", "-1", "--format=%s", sha])).trim();
  } catch {
    return "";
  }
};
const cutSubject = () => subjectAt(head);

// A `for: subject` line is checkable only against a commit whose message this gate can read, and
// there are three ways it cannot: it names a tree, which has no message; it names only a patch-id,
// which hashes the change and not the message; or it names a commit this checkout does not have,
// which is the ordinary state of a head after a force-push - exactly when a subject gets amended.
//
// All three stop. Blocking on them is the failure this cut was written to remove, and clearing them
// is worse: `subjectAt` returns an empty string for a commit it cannot read, so a comparison would
// answer "the message changed" and a refusal about a subject would stop blocking precisely when the
// amend it was written for happened. This is the same branch the patch-id spelling already takes.
const unreadableSubjectRefusal = refusals.find((review) => {
  if (forOf(review) !== "subject") return false;
  const headField = fieldOf(review, "head");
  if (!headField) return true;
  return subjectAt(headField.sha) === "";
});
if (unreadableSubjectRefusal) {
  const headField = fieldOf(unreadableSubjectRefusal, "head");
  const treeField = fieldOf(unreadableSubjectRefusal, "tree");
  const patchField = fieldOf(unreadableSubjectRefusal, "patch-id");
  const why = !headField
    ? treeField
      ? `it names a tree (${treeField.sha}), and a tree carries no message`
      : `it names only a patch-id (${patchField ? patchField.sha : "none"}), which hashes the change and not the message`
    : `it names commit ${headField.sha}, which this checkout does not have`;
  stop(
    "a refusal says it is about the commit subject and names no commit this gate can read the subject from",
    `Refused-by: ${unreadableSubjectRefusal.reviewer}` +
      (unreadableSubjectRefusal.reason ? ` - ${unreadableSubjectRefusal.reason}` : "") +
      `\nWhy it cannot be read: ${why}.` +
      "\nA `for: subject` refusal blocks while the message it named is the message being merged, so the gate has to read that message. Name the refused commit - `Refused-by: <name>, head <sha>, for: subject` - and make sure that commit is in this checkout; or write `for: diff` if the objection was to the content, which is what an absent field means."
  );
}

// A refusal blocks the thing it names whatever sits beside it, and it is checked before any
// signature. With several fields on a line, any of them matching is enough: a reviewer who refused
// a cut is refusing that content, whichever of its names they wrote down.
const refusedHead = refusals.find((r) => {
  const headField = fieldOf(r, "head");
  const treeField = fieldOf(r, "tree");
  // A tree field carrying the landing head's value is the same claim as a head field carrying it: the
  // reviewer quoted the commit under the other word. Without this term such a refusal was "not this
  // cut" and clearable, while the identical value under `head` blocked - the position-dependent hole
  // that matching on words in the clearing was supposed to close, left open on this side.
  if ((headField && (namesHead(headField.sha) || namesHeadTree(headField.sha))) || (treeField && (namesHeadTree(treeField.sha) || namesHead(treeField.sha)))) {
    return true;
  }
  // A refusal about the subject outlives the commit it was written against: an amend moves the head
  // and can leave the message exactly as it was, which is the case this field exists for. It clears
  // when the message it named is no longer the message being merged.
  if (forOf(r) !== "subject") return false;
  return Boolean(headField) && subjectAt(headField.sha) === cutSubject();
});
if (refusedHead) {
  fail(
    "a reviewer refused this head",
    `Refused-by: ${refusedHead.reviewer}` +
      (refusedHead.reason ? ` - ${refusedHead.reason}` : "") +
      `\nHead: ${head}${headTree ? ` (tree ${headTree})` : ""}` +
      (forOf(refusedHead) === "subject"
        ? `\nThis refusal is about the commit subject, and the head being merged carries the message it named: "${cutSubject()}".`
        : "") +
      "\nA refusal on the head being merged blocks it whatever signatures the body also carries. Resolve the objection and have the reviewer sign the head that lands."
  );
}

const patchRefusals = refusals.filter((r) => fieldOf(r, "patch-id"));
const refusedPatch = patchRefusals.find((r) => {
  if (!namesPatchId(fieldOf(r, "patch-id").sha)) return false;
  // `for: diff`, and every refusal written before the field existed, blocks while the patch-id it
  // names is the one being merged: the reviewer examined exactly that content.
  if (forOf(r) !== "subject") return true;
  // `for: subject` blocks while the message is unchanged. A line with no readable head has already
  // stopped above, so the subject here comes from a commit the gate has read.
  return subjectAt(fieldOf(r, "head").sha) === cutSubject();
});
if (refusedPatch) {
  fail(
    "a reviewer refused this cut's patch-id",
    `Refused-by: ${refusedPatch.reviewer}, patch-id ${fieldOf(refusedPatch, "patch-id").sha}` +
      (refusedPatch.reason ? `\nThe reviewer's reason, in its own words: ${refusedPatch.reason}` : "") +
      `\nThe gate computes ${cutPatchId()} for the diff ${patchIdRange} (head ${head}${headTree ? `, tree ${headTree}` : ""}).` +
      (forOf(refusedPatch) === "subject"
        ? `\nThis refusal is about the commit subject, and the head being merged carries the message it named: "${cutSubject()}".`
        : "\nThis refusal is about the diff, and the cut's patch-id is the one it names.") +
      "\nA refusal blocks the patch-id it names however many signatures sit beside it. A cut that is refused and signed is refused: re-cut it, have the reviewer sign the new id, and leave the refusal in the body or in a comment as the record."
  );
}

// Every refusal that did not stop above names something this pull no longer carries: an earlier head,
// an earlier patch-id. Until this existed those lines were in neither list and nothing said so - and
// that is the case a refusal is written for, not an edge of it. A refused cut is force-pushed or
// amended, the new head is signed, and the objection about the old one is silently in neither list:
// three refusals went up on 2026-12-26 and a refused head was re-cut within the hour, so the shape is
// the ordinary one for a rework.
//
// So an unaccounted refusal stops the gate until the body or a comment says what happened to it. The clearing is a
// companion line, `Superseded: patch-id <id>` or `Superseded: head <sha>`, naming what the refusal
// named: the diff it objected to is gone and the refusal stays in the body or in a comment as the record. A refusal
// about the head being merged still blocks above, whatever clearing sits beside it, and a clearing
// that names something else clears nothing.
// The clearing names a field word AND a value, and it clears only a refusal that named that same
// word with that same value. Comparing the value alone made the word decorative: `Refused-by: ...,
// head <A>` was cleared by `Superseded: patch-id <A>`, so a body could say the diff was superseded
// when what the reviewer named was a commit - and a label a person can fill in without thinking
// about what it answers is the same defect as a check whose name answers a narrower question than
// its reader assumes. Matching on the word and the value together also makes the position of the
// field irrelevant, which it was not before: the same value under `tree` was clearable while it
// blocked under `head`. A refusal that names more than one field needs each of them named, because
// a clearing that accounts for half a refusal has not accounted for the objection.
const clearedBy = (review) => {
  const named = review.fields.filter((field) => IDENTIFYING.has(field.field));
  if (named.length === 0) return false;
  return named.every((field) => superseded.some((line) => line.field === field.field && line.sha === field.sha));
};
// Every refusal still standing here named something this pull does not carry: a refusal about the
// head, its tree or the diff's patch-id has already stopped above, so what is left is an earlier head
// or an earlier id. It is accounted for by a clearing or it stops the gate. There is deliberately no
// second "is this about the cut" check here: one existed, it refused the same inputs the two blocks
// above already refuse, and a case that two paths can satisfy cannot say which one ran.
const unaccounted = refusals.filter((review) => !clearedBy(review));
if (unreadableRefusals.length > 0) {
  fail(
    "a refusal names nothing this gate can match, so nothing it says can be answered or cleared",
    unreadableRefusals.map((line) => `  ${line}`).join("\n") +
      "\n\nA refusal names the thing it refused with `head <sha>`, `tree <sha>` or `patch-id <id>` - the same three fields a signature uses - because a gate that cannot match it cannot block it, and a refusal that blocks nothing reads as an objection that was answered. Write the field the reviewer meant, or take the line out."
  );
}
if (unaccounted.length > 0) {
  fail(
    "a refusal names something that is not this cut, and neither the body nor a comment says it was superseded",
    unaccounted
      .map((review) => {
        const named = review.fields.filter((field) => IDENTIFYING.has(field.field));
        return (
          `Refused-by: ${review.reviewer}` +
          named.map((field) => `, ${field.field} ${field.sha}`).join("") +
          (review.reason ? ` - ${review.reason}` : "") +
          `\nThe gate cannot match it to the head being merged (${head}${headTree ? `, tree ${headTree}` : ""}) or to the diff's patch-id (${cutPatchId() || "not computed"}).`
        );
      })
      .join("\n\n") +
      "\n\nA refusal about a head or a diff this pull no longer carries belongs in the body or in a comment as the record, and it has to say so: write `Superseded: patch-id <the id the refusal named>` - or `Superseded: head <sha>` - under it, in the body or in a comment. Without that line the gate cannot tell a refusal that was answered from one that was dropped, and a dropped refusal is how a refused cut gets re-cut and signed with the objection still standing."
  );
}

// A refusal about the subject that has since been repaired is reported rather than silently dropped:
// the line stays in the body or in a comment as the record, and the reader of this log is told which message it named
// and that the message being merged is no longer it. Printed before anything can pass, because a
// cleared refusal is the whole point of the field and a log that says only "OK" hides it.
for (const review of refusals) {
  if (forOf(review) !== "subject") continue;
  const named = fieldOf(review, "head") ?? fieldOf(review, "tree");
  if (!named) continue;
  const was = subjectAt(named.sha);
  if (was === "" || was === cutSubject()) continue;
  console.log(
    `pr verdict: the refusal by ${review.reviewer} was about the commit subject, and the subject has since changed - it named "${was}", the head being merged says "${cutSubject()}". It does not block.`
  );
}

// A patch-id in a body is a record of what a reviewer had in front of them, not a claim this gate
// can check. It hashes the paths and the changed lines and drops the hunk header, so two insertions
// in different functions of one file are one id: an id that matches says the text of the change is
// the same and says nothing about whether anybody read it. The gate therefore records the id and
// compares the diff itself - file set, then the changed lines per file in order, then blobs when the
// two sides were cut from the same base. The id is printed in every message that carries one, so a
// reader can find the line a message is about.

// Every reviewer who signed, one entry per name. The dedupe is on the NAME, not on the line and not
// on the field: one reviewer writing `head <H>` on one line and `patch-id <P>` on the next wrote two
// lines about one review, and before this they counted as two signatures because the shas differ -
// which is the shape every lane actually writes, and the hole a per-line dedupe leaves open. Two
// distinct names is the most a body-only gate can mean, because the gate's header already says it
// cannot require the reviewer to be anyone in particular.
// A line that names the head and a tree the head does not have is not a signature on the head. The
// tree is the part a reviewer quotes to prove which content they read, so a wrong one is a wrong
// claim, and admitting the line on the head beside it would make the tree decorative: a body could
// carry the right head, any tree at all, and pass. This is the other direction of the same hole as a
// nine-character head - one field matching cannot vouch for the field beside it.
const contradictoryTrees = verdicts
  .map((review) => ({ review, headField: fieldOf(review, "head"), treeField: fieldOf(review, "tree") }))
  .filter(
    ({ headField, treeField }) =>
      Boolean(headField) &&
      Boolean(treeField) &&
      isFullSha(headField.sha) &&
      namesHead(headField.sha) &&
      !namesHeadTree(treeField.sha) &&
      !namesHead(treeField.sha),
  );
if (contradictoryTrees.length > 0) {
  fail(
    "a verdict line names the head and a tree that is not the head's",
    contradictoryTrees
      .map(
        ({ review, treeField }) =>
          `Line: ${review.reviewer}: head ${head}, tree ${treeField.sha}` +
          `\nThe head's tree is ${headTree ?? "(not given; pass --head-tree)"}.`,
      )
      .join("\n") +
      "\nA tree names the content a reviewer read, so a tree the head does not have is a claim about different content. Sign the head's own tree, or name the head and the base of the diff you read - the gate replays that diff and compares it to the one being merged."
  );
}

// A line that named a commit which is not the head being merged, and carried no base and no range, is
// the line a re-parent drops: the gate has nothing to replay for it, and the sha it names is the one
// the replay moved. The refusal names it rather than leaving the lane to work out why its signature
// vanished - "fewer signatures than this cut requires" is true of a line that fell for this reason and
// of one that fell for any other, and a lane that re-signs the same way meets the same red. The
// document already states the cost (docs/WORKFLOW.md, "What a verdict line carries"); this is the
// instrument saying it at the moment it applies (row 4336).
const namedAHeadThatMoved = () =>
  verdicts.filter((review) => {
    const fields = review.fields ?? [];
    if (fields.some((field) => field.field === "range" || field.field === "base" || field.field === "merge-base")) {
      return false;
    }
    const headField = fieldOf(review, "head");
    const treeField = fieldOf(review, "tree");
    const named = headField ? headField.sha : treeField ? treeField.sha : "";
    if (!named) return false;
    const patchField = fieldOf(review, "patch-id");
    if (patchField && cutPatchId() && patchField.sha === cutPatchId()) return false;
    return !namesHead(named) && !namesHeadTree(named);
  });

/** The sentence a lane needs when its line fell for that reason, or "" when none did. */
const movedHeadSentence = () => {
  const moved = namedAHeadThatMoved();
  if (moved.length === 0) return "";
  return (
    "\nThese line(s) named a commit that is not the head being merged, and no base or range, so there is no diff for the gate to replay: " +
    moved
      .map((review) => {
        const field = fieldOf(review, "head") ?? fieldOf(review, "tree");
        return `${review.reviewer} (${field.field} ${field.sha}, against head ${head})`;
      })
      .join("; ") +
    `. If this cut was re-parented, that commit is the head it had before the replay and the change is the same - re-sign at ${head}` +
    (cutPatchId() ? `, or name the patch-id ${cutPatchId()} alone, which survives a re-parent because the gate computes it from the merge base` : "") +
    ". A line that names the head and its base as two fields - `head <sha>, base <sha>` - is admitted on the diff the gate replays, so it survives the next move too."
  );
};

/**
 * The lines that start with a review label and never became fields, named at the count (row 4358).
 *
 * A separator the gate does not read - a semicolon, the word `and`, a pipe between two fields - drops
 * the line before it is a signature, and the warning that names it printed only on a green run,
 * beside the OK line. On a red run the one message a refused lane needs was the one it never saw, so
 * it re-signed the same way and met the same red. The count refusal carries them now, with the
 * separator each line wrote, because the fix is a character rather than a re-sign.
 */
const unreadableSentence = () => {
  if (unreadable.length === 0) return "";
  return (
    "\nThese line(s) start with the review label and did not become fields, so they are not counted: " +
    unreadable
      .map((entry) => `${entry.line}${entry.separator ? ` - the fields are separated by ${JSON.stringify(entry.separator)}` : ""}`)
      .join("; ") +
    ". A review line separates its fields with a comma or a space."
  );
};

const matching = [];
const selfSigned = [];
const landingBase = cutPatchId() ? patchIdRange.split("..")[0] : "";
// The identities this pull carries, read from its own commits (row 4338).
//
// A verdict line's label was free text with nothing asked of it, so a line signed with the pull
// author's own name counted as one of the two distinct reviewers: the gate's own run on #3099
// returned "2 distinct reviewer(s) signed" with `Reviewed-by: Zeyad Ali` as one of them. "Distinct"
// was distinct label text - `matching` dedupes on the reviewer's words - and the author's words
// differ from every lane's, so the line was a second reviewer as far as this file could tell.
//
// The rule is the identity and not the shape. A shape rule - requiring a lane or numbered-reviewer
// form - would stop a bare personal name and still admit a lane that types the author's name; the
// line that got through was the author's own, so the identity is the narrower rule and the stronger.
//
// Read from the commits the caller names, because those are the pull. A commit this checkout does
// not have cannot answer, and the gate says which rather than reading silence as "no identity".
// A name as a person writes it and as git records it are not the same string. Every commit on this
// repository carries `Zeyad  Ali` with two spaces, and the line that got through on #3099 read
// `Zeyad Ali` with one - so a set built from the commits and a label typed by a person matched
// nothing, and the rule was inert on exactly the line it was filed for. Both sides are collapsed to
// single spaces and lowercased before they are compared.
const identityOf = (name) => laneKey(name);

const pullIdentities = (() => {
  const names = new Map();
  const unreadable = [];
  for (const sha of commits) {
    try {
      const out = execFileSync("git", ["show", "-s", "--format=%an%n%cn", sha], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.split("\n")) {
        const name = line.trim();
        if (name && !names.has(identityOf(name))) names.set(identityOf(name), sha);
      }
    } catch {
      unreadable.push(sha);
    }
  }
  return { names, unreadable };
})();

// An empty list is not "no identity found", it is "nothing was looked at", and the caller can
// legitimately produce one: `.github/workflows/pr-verdict.yml` writes the list with
// `git rev-list <base>..pr-head`, which is empty when the branch carries no commits ahead of its
// base, and nothing in the workflow refuses that. So this says it out loud rather than stopping the
// run - a stop would fail a landing for a reason that is not the cut - and the count it is about to
// report is marked as unchecked by the identity rule.
// It is not printed here any more: the fact travels in the OK line, which is the line a reader
// quotes. A caveat on a separate stdout line above a green verdict is the shape this row exists to
// close - the run passes and the qualification is somewhere else.
for (const review of verdicts) {
  const patchField = fieldOf(review, "patch-id");
  const headField = fieldOf(review, "head");
  const treeField = fieldOf(review, "tree");
  // What the line says it read, and whether that diff is the one being merged.
  const range = signedRangeOf(review);
  const content = range && landingBase ? sameChange(range.base, range.head, landingBase, head) : null;
  const contentOk = Boolean(content && content.same);
  // A `head` field naming the head's tree, or a `tree` field naming the head, is the same claim: the
  // word on the line says which of the two the reviewer meant to quote, and both are corroboration
  // for the same commit.
  const shaOk = (field) => Boolean(field && (namesHead(field.sha) || namesHeadTree(field.sha)));
  const headOk = shaOk(headField);
  const treeOk = shaOk(treeField);
  // The patch-id-only line, admitted above by comparing the id it names to the id this gate computed.
  // It has no head, no tree and no base by design: the id is the whole claim.
  const patchIdOnly =
    Boolean(patchField) &&
    !headField &&
    !treeField &&
    !range &&
    Boolean(cutPatchId()) &&
    patchField.sha === cutPatchId();
  if (!contentOk && !headOk && !treeOk && !patchIdOnly) continue;
  // A label that is an identity on this pull is not a second reviewer, however well its fields
  // check out (row 4338). Recorded rather than dropped, so the refusal can name it.
  // Two parts, and both are needed. A lane writes `<name>, <lane>`, so the whole label is not an
  // identity and its first comma segment is; but a person's git name can itself carry a comma -
  // `Doe, John` - so splitting first would miss the whole-label match and count the author's own
  // line again. Whole label first, its first segment only if that misses, both normalised.
  const authorOfThisPull =
    pullIdentities.names.get(identityOf(review.reviewer)) ??
    pullIdentities.names.get(identityOf(review.reviewer.split(",")[0]));
  if (authorOfThisPull) {
    selfSigned.push({ reviewer: review.reviewer, commit: authorOfThisPull });
    continue;
  }
  if (matching.some((seen) => laneKey(seen.reviewer) === laneKey(review.reviewer))) continue;
  matching.push({
    reviewer: review.reviewer,
    field: patchIdOnly ? "patch-id" : contentOk ? "content" : treeOk ? "tree" : "head",
    sha: patchIdOnly ? patchField.sha : contentOk ? range.head : treeOk ? treeField.sha : headField.sha,
    // The id the line carried. Compared, not merely recorded, on the patch-id-only shape; recorded
    // beside a diff the gate compared itself on the range shape.
    recordedPatchId: patchIdOnly ? patchField.sha : contentOk && patchField ? patchField.sha : "",
    signedBase: contentOk ? range.base : "",
  });
}

// The count the protocol asks for, and the floor the environment cannot go under.
const SIGNATURE_FLOOR = 2;

const requiredSignatures = (() => {
  // Two, and refused rather than coerced. The count is the whole rule this gate enforces, so a value
  // it cannot read is the caller's mistake to fix and not a number to guess at: reading a typo as 1
  // made every mistyped invocation check less than the caller asked for, in the quiet direction, on
  // the one question the gate exists to answer.
  //
  // Three shapes reach here and they are kept apart, because `value()` cannot tell the first from the
  // third: the flag absent (the environment, then two), the flag present with a value, and the flag
  // present with nothing after it. The last is a value the caller meant to give and did not, so it is
  // refused by name rather than read as the default - which is the shape `--require-signatures` last
  // on a command line takes, and the one that used to fall through in silence.
  const at = args.indexOf("--require-signatures");
  const fromEnvironment = at === -1;
  const raw = fromEnvironment
    ? (process.env.PR_REQUIRE_SIGNATURES ?? String(SIGNATURE_FLOOR))
    : (args[at + 1] ?? "");
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    stop(
      `--require-signatures ${JSON.stringify(raw)} is not a count this gate can use`,
      "The value must be a whole number of at least 1. A flag with nothing after it is refused rather than read as the default, because the number decides whether a cut lands with the signatures it is supposed to have."
    );
  }
  // The flag is taken as given; the environment is clamped up. A count read from the environment was
  // the count itself until this, so `PR_REQUIRE_SIGNATURES=1` left in a shell halved the gate on a
  // question nobody had re-decided. Clamping is said out loud rather than applied quietly: a caller
  // who meant one signature learns here that the run checked two.
  if (fromEnvironment && parsed < SIGNATURE_FLOOR) {
    console.error(
      `pr verdict: PR_REQUIRE_SIGNATURES is ${parsed}, below the ${SIGNATURE_FLOOR} this gate requires, so it is read as ${SIGNATURE_FLOOR}: the environment may raise the count and not lower it.`
    );
    return SIGNATURE_FLOOR;
  }
  return parsed;
})();
// Said before the verdict, so a green run is read with it: the identity rule can only answer for the
// commits this checkout has, and a pull whose commits are missing here is a pull it did not check.
if (pullIdentities.unreadable.length > 0) {
  console.error(
    `pr verdict: the identity rule could not read ${pullIdentities.unreadable.length} commit(s) this checkout does not have, so no label was checked against their authors or committers: ${pullIdentities.unreadable.join(", ")}.`
  );
}
// The lines this gate refused as signatures, named rather than dropped (row 4338). A body carrying
// one of these is a body whose count a person should read, so it is printed on a green run too.
if (selfSigned.length > 0) {
  // On stdout with the rest of the accounting rather than on stderr: this is part of what the count
  // is made of, and a green run's stderr is not where a reader looks for the count's own terms.
  console.log(
    `pr verdict: ${selfSigned.length} verdict line(s) name an author or committer of this pull, so they are not signatures:`
  );
  for (const entry of selfSigned) console.log(`  Reviewed-by: ${entry.reviewer} (an identity on ${entry.commit})`);
  console.log(
    "A signature is a second person's line. Sign with the lane you are, not with the account that posted it."
  );
}
// A patch-id on a line is compared whenever the line carries one. It used to be compared only on a
// line that named nothing else, so a line carrying a correct head and a wrong id was admitted on the
// head alone: the signature pointed at a number nobody had checked (row 01MB3G9NNTZ). The head is a
// second thing to verify now, not an alternative to verifying the id.
//
// A line whose only identifying field is a patch-id still names no diff, and is admitted on the id
// alone - that shape is why the id is a field at all. It needs no base to be reconstructed from: the
// gate computes the id for the diff being merged and compares the two.
const idLines = verdicts.filter((review) => Boolean(fieldOf(review, "patch-id")) && isCurrentLine(review));
// A line that carries an id and nothing else has no other coordinate to be read on, so an id this run
// cannot compute leaves it uncheckable and it stops. A line that also names a head, a tree or a range
// is still read on those, and the comparison below simply cannot add to it.
const idOnlyLines = idLines.filter((review) => {
  const fields = review.fields ?? [];
  // A range, a base or a merge-base is a coordinate too, even though none of them is identifying on
  // its own: it says which two trees the line read, so the line is read on that and never reaches
  // the "names nothing this gate can check" answer.
  const namesACoordinate = fields.some(
    (field) =>
      field.field !== "patch-id" &&
      (IDENTIFYING.has(field.field) ||
        field.field === "range" ||
        field.field === "base" ||
        field.field === "merge-base"),
  );
  return !namesACoordinate;
});
if (idLines.length > 0) {
  const computed = cutPatchId();
  if (!computed && idOnlyLines.length > 0) {
    stop(
      "a verdict line carries a patch-id and nothing else, and this run has nothing to compute it from",
      idOnlyLines.map((review) => `Verdict: ${review.reviewer}: ${review.fields.map((field) => `${field.field} ${field.sha}`).join(", ")}`).join("\n") +
        "\nA patch-id is checked by comparing it to the id this gate computes for the diff being merged, and this run has nothing to compute it from: pass `--base`, the base the pull request was based on."
    );
  }
  // Nothing to compare against when the diff is empty: there is no id for the change, and the line is
  // answered on whatever else it names.
  const wrong = computed
    ? idLines.filter((review) => (fieldOf(review, "patch-id") ?? {}).sha !== computed)
    : [];
  if (wrong.length > 0) {
    fail(
      "a verdict line names a patch-id that is not the diff being merged",
      wrong
        .map(
          (review) =>
            `Verdict: ${review.reviewer}: patch-id ${fieldOf(review, "patch-id").sha}` +
            (review.source ? ` (${review.source})` : "")
        )
        .join("\n") +
        `\nThe diff being merged has patch-id ${computed}. A patch-id names the change itself, so this line is about a different change - the one it signed has moved, or it was written for another cut.` +
        "\nA head beside the id does not stand in for it: the head says which commit the reviewer read, the id says which change, and a line can carry a correct head while the id belongs to something else." +
        "\nWithdraw it: delete the comment that carries it, or take it out of the body, so the only patch-id lines left name the diff being merged. This check runs before either signature check is reported - before the identity arm and before the count - so a pull is told about a stale line whatever its signature count is, rather than learning it one run after it adds the signature that hid it."
    );
  }
}

if (matching.length === 0 && selfSigned.length > 0) {
  fail(
    "the verdict line names an author of this pull, so this pull carries no signature",
    selfSigned.map((entry) => `Line: Reviewed-by: ${entry.reviewer} (an identity on ${entry.commit})`).join("\n") +
      `\nThe diff being merged is ${patchIdRange || `${landingBase}..${head}`}.` +
      `\nThis cut requires ${requiredSignatures} signature(s) and the body carries 0 distinct reviewer(s): a label that matches a git author or committer name on the pull is not a second reviewer.` +
      "\nThe rule is an identity, not a shape - a lane name that happens to be an author's name is refused the same way - so sign with the lane you are, and have the second line written by the lane that read it."
  );
}

// A line that starts with the label and did not become fields is not silence, and it is not a count
// either: "fewer signatures than this cut requires" was printed over a body whose second signature was
// sitting in it, unreadable, and the lane spent a cycle looking for a reviewer instead of a typo. The
// fault the gate can name is the one it should name. The register rows about a line that does not
// parse are 4533 - the carriage return a browser edit box writes, which cost three cycles on
// 1 January - and 4538; the rows about a count are a different set, and citing one of those here sent
// a reader to a rule about a comma inside a reviewer's name.
if (unreadable.length > 0 && matching.length > 0 && matching.length < requiredSignatures) {
  fail(
    "a verdict line did not parse, so this cut is short of the signatures it requires",
    unreadableSentence().replace(/^\n/, "") +
      `\nThis cut was checked with --require-signatures ${requiredSignatures} and ${matching.length} line(s) parsed as distinct reviewer(s): ${matching.map((v) => v.reviewer).join(", ")}. The line above did not, so it is not counted - and it is the line to fix, not a missing reviewer.`
  );
}

if (matching.length > 0 && matching.length < requiredSignatures) {
  fail(
    "fewer signatures than this cut requires",
    `Matching: ${matching.map((v) => `${v.reviewer} (${v.field} ${v.sha})`).join(", ")}` +
      `\nThis cut was checked with --require-signatures ${requiredSignatures} and the body carries ${matching.length} distinct reviewer(s).` +
      "\nA money cut needs the lanes it is supposed to have rather than any one verdict line: the count is declared by the caller, because nothing in the tree decides which cuts are money cuts." +
      movedHeadSentence() +
      unreadableSentence()
  );
}

if (matching.length >= requiredSignatures) {
  const first = matching[0];
  const how = first.field === "content"
    ? `the diff ${first.signedBase}..${first.sha}` +
      (first.recordedPatchId
        ? ` (patch-id ${first.recordedPatchId} recorded, not compared; the diff's own patch-id is ${cutPatchId()})`
        : "") +
      `, which the gate compared to the diff being merged: same files, same changed lines in order`
    : first.field === "patch-id"
      ? `the diff whose patch-id is ${first.sha}, which the gate computed from the merge base itself and compared whole`
      : first.field === "tree"
        ? `tree ${first.sha}, which is the tree of the head being merged`
        : `head commit ${first.sha}, which is the head being merged`;
  // The distinct names, not the matched lines. A gate that says "two signatures" and lists one name
  // twice is a gate reporting its own bug, and the doubled name is how the last hole was found.
  const names = matching.map((v) => v.reviewer);
  console.log(
    `pr verdict: sources - the body${commentsFile ? ` and ${commentsRead} comment(s) from the write set${commentsSkipped > 0 ? `, ${commentsSkipped} skipped as outside it` : ""}` : ", and no comments were handed to this run"}.`
  );
  console.log(
    `pr verdict: OK - ${names.join(", ")} reviewed ${how}` +
      ` (head ${head}${headTree ? `, tree ${headTree}` : ""})` +
      (requiredSignatures > 1
        ? `, and this cut requires ${requiredSignatures} signatures: ${names.length} distinct reviewer(s) signed.`
        : ".") +
      // The warning below goes to stderr on a run that exits 0, and a reader who skims past it reads
      // the OK line as a checked label. The line a person quotes is this one, so the fact travels in
      // it: the identity rule is the local convenience, the required `identity` job is the
      // enforcement, and a green run here is not evidence that any label was checked.
      (pullIdentities.unreadable.length > 0
        ? ` The identity rule did not run: ${pullIdentities.unreadable.length} of this pull's commit(s) are not in this checkout, so no label was checked against their authors or committers.`
        : "") +
      // An empty commits file is legitimate - `git rev-list base..head` prints nothing when the branch
      // carries no commits ahead of its base - but it means the identity rule looked at nobody, and
      // that used to be said on a stdout line of its own above the verdict.
      (commits.length === 0
        ? " The commits file named no commits, so no label was checked against an author of this pull: the count above is unchecked by the identity rule."
        : "")
  );
  // The other half of the same question. The count above is about lines this gate read; a body can
  // carry more review lines than the ones it read, and until this printed, a line that started with
  // the label and carried something the parser does not accept - a scope clause after the fields, a
  // misspelled field, a sha of the wrong shape - vanished on a green run: not in the OK line, not on
  // stderr, nowhere. A person counting names in that line against the lines in the body was the only
  // thing that noticed, which is a procedure standing in for an instrument. It is a warning and not
  // a refusal: the signatures that did parse are the signatures, and this says how many lines did
  // not become one, by name, so a reviewer can fix the trailer rather than wonder where it went.
  if (unreadable.length > 0) {
    console.error(
      `pr verdict: ${unreadable.length} line(s) start with a review label and did not parse, so they are not counted as signatures:`
    );
    for (const entry of unreadable)
      console.error(`  ${entry.line}${entry.separator ? ` (the fields are separated by ${JSON.stringify(entry.separator)})` : ""}`);
    console.error(
      "A trailer is bare - the label, the reviewer, then head, tree, patch-id or range with a sha after it, and nothing else. A note or a scope belongs in the body above it."
    );
  }
  process.exit(0);
}


const stale = [];
for (const review of verdicts) {
  const range = signedRangeOf(review);
  const content = range && landingBase ? sameChange(range.base, range.head, landingBase, head) : null;
  // A line whose diff is the one being merged is a signature on the content and is not stale, which
  // the loop above has already counted. Everything else that names a commit of this pull request is
  // a reference this gate has to answer.
  if (content && content.same) continue;
  for (const field of review.fields ?? []) {
    if (field.field === "patch-id") continue;
    if (namesHead(field.sha) || namesHeadTree(field.sha)) continue;
    if (!inCommits(field.sha)) continue;
    stale.push({ ...field, reviewer: review.reviewer, range, why: content ? content.why : "" });
  }
}
if (stale.length > 0) {
  const unreadable = stale.filter((entry) => !entry.range);
  if (unreadable.length > 0) {
    stop(
      "a verdict line names a head and no base, so the signed diff cannot be reconstructed",
      unreadable.map((entry) => `Verdict: ${entry.field} ${entry.sha} (${entry.reviewer})`).join("\n") +
        (patchIdProblem ? `\n${patchIdProblem}.` : "") +
        "\nThe parent of a commit is the change of that one commit, and the merge base moves whenever the branch it is measured against moves, so neither can stand in for the base a reviewer read. A signature this gate cannot reconstruct is one it cannot check, and it refuses rather than compare two trees the line did not name. Re-sign with the base named: `Reviewed-by: <name>, head <sha>, base <sha>`."
    );
  }
if (stale.length > 0 && !landingBase) {
  // The line names a diff, and the gate cannot reconstruct the one being merged: no base was given,
  // or the base it was given cannot be measured from. That is a stop, not a refusal - the line may be
  // exactly right and the gate simply cannot say.
  stop(
    "the diff being merged could not be reconstructed, so no line can be compared to it",
    `${patchIdProblem || "no base was given"}.\n` +
      stale.map((entry) => `Verdict: ${entry.field} ${entry.sha} (${entry.reviewer})`).join("\n") +
      "\nPass --base <sha> (the branch this pull request merges into) and run where both commits are present."
  );
}
  const reasons = [...new Set(stale.map((entry) => entry.why).filter(Boolean))];
  fail(
    "the diff being merged is not the diff this verdict names",
    `Head: ${head}${headTree ? ` (tree ${headTree})` : ""}` +
      `\nThe diff being merged is ${patchIdRange || `${landingBase}..${head}`}.` +
      stale.map((entry) => `\nVerdict: ${entry.field} ${entry.sha} (${entry.reviewer}), signed ${entry.range.base}..${entry.range.head}`).join("") +
      (reasons.length ? `\n${reasons.join("; ")}.` : "") +
      "\nA patch-id would not settle this: it drops the hunk header, so the same lines moved to a different function carry the same id. What the gate compares instead is the file set, then the changed lines of each file in order with the code they sit beside and no line numbers, then the file blobs when both sides were cut from the same base. Review the head and write a new line."
  );
}

// The same distinction for the head, which this file had only for the base until row
// todo-01MB4AE96J9FPWJND1BYJJBEWD. A `head <sha>, base <sha>` line whose head is not in this clone
// reached `sameChange`, which answers `one of the two diffs could not be read`, and the run failed
// with "the diff being merged is not the diff this verdict names" - a finding about content for a
// range it never read. Measured on a fixture before this existed: the headline said the diff was not
// the one signed, and only the trailing clause admitted that neither could be read. Twice in one
// night a lane read that as its cut being wrong, which is why the message matters more than the
// mechanism here.
//
// Only a line carrying both a full head and a full base is stopped: a head alone has no diff to
// replay and keeps the answer it has (it stops as a head with no base), and a base alone is refused
// by name above, so a partial line is never turned into an unreadable one. Signatures only, not
// refusals: a refusal blocks whatever it names and is cleared by a supersession line, so stopping the
// whole run for a refusal that names a head the force-push removed would take away the mechanism that
// clears it. The absence is read with `cat-file -e`, the way the base's is, so a shallow clone and a
// deleted head are one finding - and it is a finding about this checkout, not about the cut.
const unresolvedHeads = verdicts.flatMap((review) => {
  if (!isCurrentLine(review)) return [];
  const range = signedRangeOf(review);
  if (!range || !isFullSha(range.head) || !isFullSha(range.base)) return [];
  // A line naming the head being merged is admitted by that name, and a run whose own head is absent
  // is a broken invocation with its own answer; this stop is about the older head a line names when
  // the branch has moved, which is the state a lane meets mid-cut.
  if (range.head === head) return [];
  try {
    execFileSync("git", ["cat-file", "-e", `${range.head}^{commit}`], { stdio: ["ignore", "pipe", "ignore"] });
    return [];
  } catch {
    return [{ reviewer: review.reviewer, sha: range.head }];
  }
});
if (unresolvedHeads.length > 0) {
  stop(
    "a verdict line names a head this checkout does not have",
    unresolvedHeads.map((entry) => `Line: ${entry.reviewer}: head ${entry.sha}`).join("\n") +
      "\nThe head names no commit in this clone, so the diff the line signed cannot be replayed and this gate cannot check the line. Fetch the commit, or re-sign against a head the pull request can see; where the head was force-pushed away, the patch-id alone names the content and no commit. This is not a finding about the cut: the content may be exactly what was reviewed."
  );
}

// A line whose diff the gate could reconstruct has an answer, and that answer is worth more than
// "none of these shas matched": it names the file, or the code the changed lines sit beside. A reader
// told only that their line names nothing goes looking for a missing field when the real answer is
// that the change moved.
// A superseded line is left out here too, and this is the arm that cost #3298: the reviewer's line at
// the removed head reached `sameChange`, which answers "one of the two diffs could not be read", and
// the run failed with a finding about content for a range it never read - while the line the reviewer
// stands behind was the live head. A readable superseded range is left out for the same reason: the
// sentence "review the head and write a new line" asks for what the reviewer has already done.
const compared = verdicts
  .filter(isCurrentLine)
  .map((review) => ({ review, range: signedRangeOf(review) }))
  .filter((entry) => entry.range && landingBase)
  .map((entry) => ({ ...entry, outcome: sameChange(entry.range.base, entry.range.head, landingBase, head) }))
  .filter((entry) => !entry.outcome.same);
if (compared.length > 0) {
  const why = [...new Set(compared.map((entry) => entry.outcome.why).filter(Boolean))];
  fail(
    "the diff being merged is not the diff this verdict names",
    `Head: ${head}${headTree ? ` (tree ${headTree})` : ""}` +
      `\nThe diff being merged is ${patchIdRange || `${landingBase}..${head}`}.` +
      compared.map((entry) => `\nVerdict: head ${entry.range.head}, base ${entry.range.base} (${entry.review.reviewer})`).join("") +
      (why.length ? `\n${why.join("; ")}.` : "") +
      "\nWhat the gate compares is the file set, then the changed lines of each file in order with the code they sit beside, then the file blobs when both sides were cut from the same base. Review the head and write a new line."
  );
}

fail(
  "the verdict names neither the head nor its tree, and no range whose content matches",
  verdicts.map((v) => `Verdict: ${v.reviewer}: ${v.fields.map((f) => `${f.field} ${f.sha}`).join(", ")}`).join("\n") +
    `\nHead: ${head}${headTree ? ` (tree ${headTree})` : " (its tree was not given, so a verdict naming a tree could not match)"}` +
    `\nNone of those shas is the head, the head's tree, or one of the ${commits.length} commit(s) this pull request would merge.` +
    "\nA patch-id on the line is compared whenever the line carries one, not recorded: a line whose id is the one this gate computes is admitted on it, and a line carrying a head as well is not admitted on the head alone. The form that survives a replay names the head and the base together: `head <sha>, base <sha>` is accepted when the diff it names is the diff being merged - the same file set, the same changed lines of each file in order with the same code beside them, and the same file blobs when both sides were cut from the same base. A re-parent that leaves all three alone keeps the line. A move that changes what the changed lines sit beside, or that changes a file's blob, voids it - the line then names a diff this pull no longer carries - and a voided line is refused by name rather than dropped from the count." +
    (base ? "" : " Pass --base so a range can be compared.") +
      movedHeadSentence() +
      // A refusal that is about one line must not leave another line unreadable in silence: a body
      // with a line that parsed and named nothing of this pull, and a second line that did not parse
      // at all, used to answer only about the first - so the lane fixed it and met the second on the
      // next run. The parse sentence is attached here, where this is the refusal that speaks.
      unreadableSentence()
);

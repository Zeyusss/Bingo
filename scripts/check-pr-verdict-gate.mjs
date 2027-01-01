#!/usr/bin/env node
// Checks the pull-request verdict gate itself: that it refuses the ways a verdict can be absent
// or wrong, and passes the ways it can be right.
//
// Why this exists: the gate's value is its exit code, and an exit code is the easiest thing
// in a file to disarm without anything else noticing. Change every process.exit(1) to
// process.exit(0) in scripts/pr-verdict-gate.mjs and the messages are all still printed
// while nothing is refused. So the refusals are pinned here, in the same shape as
// check-jest-paths-guard.mjs and check-spec-parse-gate.mjs: fixtures written to a temporary
// directory, the real gate spawned, the exit code asserted.
//
// The cases, and what each proves:
//   no verdict line at all                      exit 1  - the gate fails closed on silence
//   a line naming an older commit               exit 1  - a verdict on a tree that moved is stale
//   a line this cannot parse                    exit 1  - a verdict we cannot read is not a verdict
//   a line naming a sha from nowhere            exit 1  - it is not in this pull request
//   a line naming the head                      exit 0  - and it says which reviewer and which tree
//   a nine-character head                       exit 1  - a prefix is not a name: this exact line
//                                                         passed on a `head.startsWith(sha)` match
//                                                         until 2026-12-26, nine characters and all
//   a nine-character head beside a base         exit 1  - the base does not make a short head whole
//   a full head with a tree the head lacks      exit 1  - the tree is the claim about content, and
//                                                         a matching head cannot vouch for it
//   a verdict line carrying `for:`              exit 1  - a signature carries no condition; the
//                                                         field belongs to a refusal (row 4361)
//   a line naming the head's tree               exit 0  - the tree is what a verdict usually quotes
//   a line inside a fenced code block           exit 1  - a quoted example is not a verdict
//   a line indented four spaces                 exit 1  - an indented block, a list continuation
//   a line indented as a list continuation      exit 1    and a tab are quotations, and the refusal
//   a line indented with a tab                  exit 1    names the line instead of ignoring it
//   a real verdict beside an indented one       exit 0  - the indented one is ignored, not the real one
//   a line indented by two spaces               exit 0  - the edge the four-column rule does not reach
//   a line indented by a space and a tab        exit 1  - a tab advances to the next multiple of
//   a line indented by two spaces and a tab     exit 1    four columns, so both render as code blocks
//   a verdict after a fence that never closes   exit 1  - the refusal names the fence rather than
//                                                         reporting silence
//   no inputs at all                            exit 1  - a check that cannot read its inputs has
//                                                         not checked anything, so it does not pass
//   a line naming the cut's patch-id            exit 0  - and it says it matched the patch-id
//   that cut, replayed onto a moved base        exit 0  - the diff is the one that was read, so the
//                                                         verdict carries; the tree verdict on the
//                                                         same replay is refused, which is the cost
//                                                         this field exists to remove
//   a replay whose diff changed                 exit 1  - different content, so the verdict is stale
//   a patch-id with no base to recompute it     exit 2  - the gate does not pass a number it cannot
//                                                         compute itself
//   a patch-id computed two-dot over a base     exit 1  - that diff shows the base's own newer
//     the cut does not contain                             commits as reversions and reads exactly
//                                                         like a clean diff
//   a prefix of the cut's patch-id              exit 1  - a patch-id is compared whole, never by
//                                                         prefix
//   a refusal naming another head               exit 1  - a refusal about a head this pull does not
//                                                         carry used to be in neither list and was
//                                                         dropped: the shape a rework takes
//   the same refusal, superseded                exit 0  - the body says the diff it named is gone
//                                                         and keeps the refusal as the record
//   a refusal naming another patch-id           exit 1  - and cleared by that patch-id, exit 0
//   a superseded line naming something else     exit 1  - a clearing clears only what it names
//   a clearing beside a refusal on this head    exit 1  - a refusal about this cut blocks whatever
//                                                         sits beside it
//   an indented superseded line                 exit 1  - a quotation clears nothing
//   a refusal naming nothing at all              exit 1  - it parses to nothing, so it blocked
//                                                         nothing and passed as a note beside a
//                                                         green gate
//   a signature naming nothing at all            exit 0  - the rule stops at refusals: a signature
//                                                         that names nothing simply does not count
//
//   two lines by one reviewer, head and patch-id    exit 1  - one review is one signature however
//     under --require-signatures 2                           many lines it is written on: the count
//                                                            is of distinct NAMES, which is what the
//                                                            old dedupe let through by keying on the
//                                                            (reviewer, sha) pair
//   the same two lines under two names              exit 0  - and the success line names both
//   a stale tree with no patch-id                   exit 1  - the asymmetry does not move: a head or
//                                                            a tree is forgiven only when a patch-id
//                                                            on the line matches the cut
//   one line carrying a patch-id and range fields   exit 0  - several fields on one line, any order;
//                                                            base, merge-base and range are context
//   a line naming only a base                       exit 1  - refused by name rather than counted
//                                                            as silence
// The patch-id cases drive a real repository. A patch-id is git's own arithmetic over a diff, so a
// fixture of invented shas can prove an exit code and nothing about the number; these build a base,
// a cut, a moved base and a replay, and hand the gate the shas git itself reports.
//
// Run with: npm run test:pr-verdict
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const gate = join(root, "scripts", "pr-verdict-gate.mjs");
const work = mkdtempSync(join(tmpdir(), "pr-verdict-"));

// A three-commit pull request whose head is the third commit.
const BASE = "1111111111111111111111111111111111111111";
const MIDDLE = "2222222222222222222222222222222222222222";
const HEAD = "3333333333333333333333333333333333333333";
// The head commit's tree object, which is what "git rev-parse <head>^{tree}" answers and
// what a reviewer quoting a tree is naming.
const HEAD_TREE = "5555555555555555555555555555555555555555";

const run = ({ body, head = HEAD, commits = [BASE, MIDDLE, HEAD], headTree = HEAD_TREE, base, requireSignatures, extra = [], cwd = work, comments }) => {
  const bodyFile = join(work, "body.txt");
  const commitsFile = join(work, "commits.txt");
  writeFileSync(bodyFile, body);
  writeFileSync(commitsFile, commits.join("\n"));
  const argv = [gate, "--body-file", bodyFile, "--head", head, "--commits-file", commitsFile, "--head-tree", headTree];
  if (base) argv.push("--base", base);
  // The comments as the API answers them, or the raw text when a case is testing a file the gate
  // cannot parse. Absent means the gate was handed no comments at all, which is its own case.
  if (comments !== undefined) {
    const commentsFile = join(work, "comments.json");
    writeFileSync(commentsFile, typeof comments === "string" ? comments : JSON.stringify(comments));
    argv.push("--comments-file", commentsFile);
  }
  if (requireSignatures) argv.push("--require-signatures", String(requireSignatures));
  // Raw trailing arguments, so a case can hand the gate a count it cannot read and a flag with
  // nothing after it - the two shapes a typed number never produces.
  argv.push(...extra);
  try {
    const stdout = execFileSync(process.execPath, argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, output: stdout };
  } catch (error) {
    return { status: typeof error.status === "number" ? error.status : 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
};

// The real repository the patch-id cases are measured against.
const repo = join(work, "repo");
const git = (argv, input) =>
  execFileSync("git", argv, {
    cwd: repo,
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  }).trim();
const commitAll = (message) => {
  git(["add", "-A"]);
  git(["commit", "-qm", message]);
  return git(["rev-parse", "HEAD"]);
};
const patchIdOf = (from, to) => git(["patch-id", "--stable"], git(["diff", "--no-color", from, to])).split(/\s+/)[0];

mkdirSync(repo, { recursive: true });
git(["init", "-q", "."]);
git(["config", "user.email", "gate@example.test"]);
git(["config", "user.name", "gate fixture"]);
writeFileSync(join(repo, "f.txt"), "one\ntwo\nthree\n");
const CUT_BASE = commitAll("the base");
writeFileSync(join(repo, "f.txt"), "one\nTWO\nthree\n");
const CUT_HEAD = commitAll("the cut");
const CUT_TREE = git(["rev-parse", "HEAD^{tree}"]);
const CUT_PATCH_ID = patchIdOf(CUT_BASE, CUT_HEAD);
// A commit whose author name carries two spaces, the way every commit on this repository does, and a
// label written the way a person writes a name - one space. Row 4338's first cut compared the two
// strings as they arrived, so the set held `gate  fixture` and the label `gate fixture` matched
// nothing; this fixture is the only version of it that would have failed.
git(["checkout", "-q", "-B", "double-space", CUT_BASE]);
writeFileSync(join(repo, "d.txt"), "double space\n");
git(["add", "-A"]);
git(["-c", "user.name=gate  fixture", "-c", "user.email=gate@example.test", "commit", "-qm", "a commit by a name with two spaces"]);
const DOUBLE_SPACE_HEAD = git(["rev-parse", "HEAD"]);
const DOUBLE_SPACE_TREE = git(["rev-parse", "HEAD^{tree}"]);
// A commit whose author name carries a comma, the way `Doe, John` does. The identity rule has to
// match a whole label before it splits one, or this name is unmatchable and the author's own line
// counts again.
git(["checkout", "-q", "-B", "comma-name", CUT_BASE]);
writeFileSync(join(repo, "c.txt"), "comma name\n");
git(["add", "-A"]);
git(["-c", "user.name=Doe, John", "-c", "user.email=doe@example.test", "commit", "-qm", "a commit by a name with a comma"]);
const COMMA_NAME_HEAD = git(["rev-parse", "HEAD"]);
const COMMA_NAME_TREE = git(["rev-parse", "HEAD^{tree}"]);
// The base moves: a commit off the base that touches nothing the cut touches, so the cut is not in
// its history - which is the shape of a queued cut whose branch was cut before this landed.
git(["checkout", "-q", "-B", "moved", CUT_BASE]);
writeFileSync(join(repo, "other.txt"), "somebody else's work\n");
const MOVED_BASE = commitAll("the base moves");
// The replay: the cut's own change, applied on the moved base. New commit, new tree, same diff.
git(["checkout", "-q", "-B", "replay", MOVED_BASE]);
git(["checkout", CUT_HEAD, "--", "f.txt"]);
const REPLAY_HEAD = commitAll("the cut, replayed");
const REPLAY_TREE = git(["rev-parse", "HEAD^{tree}"]);
const REPLAY_PATCH_ID = patchIdOf(MOVED_BASE, REPLAY_HEAD);
// A replay whose content really did change: one more line.
git(["checkout", "-q", "-B", "changed", MOVED_BASE]);
writeFileSync(join(repo, "f.txt"), "one\nTWO\nthree\nfour\n");
const CHANGED_HEAD = commitAll("the cut, replayed with an extra line");
const CHANGED_PATCH_ID = patchIdOf(MOVED_BASE, CHANGED_HEAD);
// The replay's anchor perturbed: the changed line is the same `TWO`, and the unchanged line after it
// is not. A comparison that reads the anchor disagrees here; one that reads only the changed lines
// passes, which is what this fixture is for.
git(["checkout", "-q", "-B", "perturbed", MOVED_BASE]);
writeFileSync(join(repo, "f.txt"), "one\nTWO\nfour\n");
const PERTURBED_HEAD = commitAll("the cut replayed beside different code");
// Two similar small blocks in one file: the same line inserted after the second line of block one,
// and after the second line of block two. The changed line is identical, the file is identical, and
// the only difference is which block it landed in - the counterexample the gate's header measures.
writeFileSync(join(repo, "blocks.txt"), "a1\na2\na3\n\nb1\nb2\nb3\n");
const BLOCKS_BASE = commitAll("two similar blocks");
git(["checkout", "-q", "-B", "insert-first", BLOCKS_BASE]);
writeFileSync(join(repo, "blocks.txt"), "a1\na2\nNEW\na3\n\nb1\nb2\nb3\n");
const INSERT_FIRST = commitAll("inserted in the first block");
git(["checkout", "-q", "-B", "insert-second", BLOCKS_BASE]);
writeFileSync(join(repo, "blocks.txt"), "a1\na2\na3\n\nb1\nb2\nNEW\nb3\n");
const INSERT_SECOND = commitAll("inserted in the second block");
// The same two-line block inserted twice, in two places whose PRECEDING unchanged line is the same
// and whose FOLLOWING line differs. A per-line anchor sees one neighbour and cannot tell the two
// apart; an anchor taken from the block's boundaries sees the line after the block and can.
writeFileSync(join(repo, "pair.txt"), "start\nend-one\n\nstart\nend-two\n");
const PAIR_BASE = commitAll("two blocks with the same line before them");
git(["checkout", "-q", "-B", "pair-one", PAIR_BASE]);
writeFileSync(join(repo, "pair.txt"), "start\nONE\nTWO\nend-one\n\nstart\nend-two\n");
const PAIR_ONE = commitAll("the block in the first place");
git(["checkout", "-q", "-B", "pair-two", PAIR_BASE]);
writeFileSync(join(repo, "pair.txt"), "start\nend-one\n\nstart\nONE\nTWO\nend-two\n");
const PAIR_TWO = commitAll("the same block in the second place");
// The same cut measured the wrong way: two-dot against a base the cut does not contain.
const TWO_DOT_PATCH_ID = patchIdOf(MOVED_BASE, CUT_HEAD);
void TWO_DOT_PATCH_ID;

const failures = [];
const check = (name, ok, detail) => {
  if (ok) {
    console.log(`pr verdict gate: ${name}`);
    return;
  }
  console.log(`pr verdict gate: ${name} - FAILED`);
  failures.push(`${name}: ${detail}`);
};

try {
  const none = run({ body: "## What\nA change with no verdict in its body.\n" });
  check("a body with no verdict line is refused", none.status === 1 && /no verdict line/.test(none.output), `exit ${none.status}: ${none.output.trim().slice(0, 300)}`);

  // The checks list shows the step's name and its colour, and the reason is what a person needs
  // before opening anything. So the refusal goes out as a workflow annotation as well as a log
  // line, and it reads as a state rather than as a fault: a required check that says "failed" on
  // every unsigned pull request is a check people learn to ignore.
  check(
    "a refusal carries its reason as a workflow annotation, reading as a state rather than a fault",
    none.status === 1 &&
      /::error::pr verdict: no verdict line in the pull request body/.test(none.output) &&
      !/::error::.*FAILED/.test(none.output),
    `exit ${none.status}: ${none.output.trim().slice(0, 300)}`,
  );

  const stale = run({ body: `Reviewed-by: reviewer-a, tree ${MIDDLE}\n` });
  check(
    "a verdict naming an older commit and no base is stopped, because the signed diff cannot be reconstructed",
    stale.status === 2 && /names a head and no base/.test(stale.output),
    `exit ${stale.status}: ${stale.output.trim().slice(0, 400)}`,
  );
  // A stop is not a refusal: the line is not wrong, it is unreadable, and the reader needs to know
  // what to write instead. The parent of a commit is the change of that one commit and the merge base
  // moves with the branch, so neither can stand in for the base the reviewer read.
  check(
    "and the stop tells the reader to re-sign with the base named",
    stale.status === 2 && /re-sign with the base named/i.test(stale.output),
    `exit ${stale.status}: ${stale.output.trim().slice(0, 400)}`,
  );

  const unreadable = run({ body: "Reviewed-by: reviewer-a, looks fine to me\n" });
  // The line starts with the label and carries nothing the parser accepts, which is now its own
  // refusal rather than the generic "none reads" sentence: a body with no signature at all says
  // nothing in the body claims a review, and a body whose only review line is unreadable says which
  // line that is. Both halves are asserted, because a check that only proved exit 1 would pass on
  // any refusal, including one that names nothing.
  check(
    "a line that starts with the label and does not parse is refused, and the line is named",
    unreadable.status === 1 &&
      /starts with the label and carries nothing this gate can read/.test(unreadable.output) &&
      /Line: Reviewed-by: reviewer-a, looks fine to me/.test(unreadable.output),
    `exit ${unreadable.status}: ${unreadable.output.trim().slice(0, 300)}`,
  );

  const foreign = run({ body: "Reviewed-by: reviewer-a, tree 4444444444444444444444444444444444444444\n" });
  check("a verdict naming a sha outside the pull request is refused", foreign.status === 1 && /neither the head/.test(foreign.output), `exit ${foreign.status}: ${foreign.output.trim().slice(0, 300)}`);

  const good = run({ body: `Some body text.\n\nReviewed-by: reviewer-a, tree ${HEAD}\n`, requireSignatures: 1 });
  check("a verdict naming the head passes, and says who reviewed which tree", good.status === 0 && good.output.includes(HEAD) && good.output.includes("reviewer-a"), `exit ${good.status}: ${good.output.trim().slice(0, 300)}`);

  const noInputs = (() => {
    try {
      execFileSync(process.execPath, [gate], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { status: 0, output: "" };
    } catch (error) {
      return { status: typeof error.status === "number" ? error.status : 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
    }
  })();
  check("run with no inputs at all it refuses rather than passing", noInputs.status === 1 && /inputs missing/.test(noInputs.output), `exit ${noInputs.status}: ${noInputs.output.trim().slice(0, 300)}`);

  const tree = run({ body: `Reviewed-by: reviewer-a, tree ${HEAD_TREE}\n`, requireSignatures: 1 });
  check(
    "a verdict naming the head's tree passes, and says it matched the tree",
    tree.status === 0 && tree.output.includes("reviewed tree") && tree.output.includes(HEAD_TREE),
    `exit ${tree.status}: ${tree.output.trim().slice(0, 300)}`
  );

  const commit = run({ body: `Reviewed-by: reviewer-a, head ${HEAD}\n`, requireSignatures: 1 });
  check(
    "a verdict naming the head commit passes, and says it matched the commit",
    commit.status === 0 && commit.output.includes("reviewed head commit"),
    `exit ${commit.status}: ${commit.output.trim().slice(0, 300)}`
  );

  // A head is forty characters or it is a prefix, and a prefix names more than one commit. Until
  // 2026-12-26 the match ran `head.startsWith(sha)`, so this exact line passed: the gate printed the
  // weaker success sentence and counted the line, and a reviewer had signed nine characters.
  const shortHead = run({ body: `Reviewed-by: reviewer-a, head ${HEAD.slice(0, 9)}\n`, requireSignatures: 1 });
  check(
    "a nine-character head is refused, and the refusal says what a head is",
    shortHead.status === 1 && /not forty characters/.test(shortHead.output) && shortHead.output.includes(HEAD.slice(0, 9)),
    `exit ${shortHead.status}: ${shortHead.output.trim().slice(0, 300)}`,
  );

  // The boundary BELOW the length rule (row 4357): under seven characters a sha is not a field, so the
  // refusal is the parse one and not the length one. A document that says "shorter than forty" without
  // this sends a lane looking for a length problem in a line the gate could not read at all.
  const sixCharacterHead = run({ body: `Reviewed-by: reviewer-a, head ${HEAD.slice(0, 6)}\n`, requireSignatures: 1 });
  check(
    "a six-character head does not parse as a field, and the refusal says so",
    sixCharacterHead.status === 1 &&
      /carries nothing this gate can read/.test(sixCharacterHead.output) &&
      !/not forty characters/.test(sixCharacterHead.output),
    `exit ${sixCharacterHead.status}: ${sixCharacterHead.output.trim().slice(0, 300)}`,
  );

  // The middle shape, which is the one a second lane actually meets: a short sha BESIDE a line that
  // parsed, with the count not met. Row 4357 recorded what this path did - the count refusal spoke and
  // the parse sentence was absent - and it closed on #3118 the morning it was filed, as a measurement
  // of the path and not a decision that the parse sentence belonged hidden there. This cut changes that
  // behaviour deliberately: the count is short BECAUSE the line did not parse, so the count is the
  // neighbouring fault, and a lane told "fewer signatures" goes looking for a reviewer that already
  // signed. The negative assertion is the load-bearing one - without it this check passes on either
  // shape and is not about the middle at all - and it now runs against the count sentence, which is the
  // assertion this check carried before the change.
  const shortHeadBesideAParsedLine = run({
    body: `Reviewed-by: reviewer-b, head ${HEAD}\nReviewed-by: reviewer-a, head ${HEAD.slice(0, 6)}\n`,
    requireSignatures: 2,
  });
  check(
    "a short sha beside a line that parsed is refused for its parse, not for the count",
    shortHeadBesideAParsedLine.status === 1 &&
      /did not parse/.test(shortHeadBesideAParsedLine.output) &&
      /did not become fields/.test(shortHeadBesideAParsedLine.output) &&
      !/fewer signatures than this cut requires/.test(shortHeadBesideAParsedLine.output),
    `exit ${shortHeadBesideAParsedLine.status}: ${shortHeadBesideAParsedLine.output.trim().slice(0, 300)}`,
  );

  // Seven is the other side of that boundary, and the pair is what makes it a boundary rather than a
  // sentence: the same line one character longer is refused for its length.
  const sevenCharacterHead = run({ body: `Reviewed-by: reviewer-a, head ${HEAD.slice(0, 7)}\n`, requireSignatures: 1 });
  check(
    "a seven-character head is refused for its length, not for its parse",
    sevenCharacterHead.status === 1 && /not forty characters/.test(sevenCharacterHead.output),
    `exit ${sevenCharacterHead.status}: ${sevenCharacterHead.output.trim().slice(0, 300)}`,
  );

  // The same line with a base beside it: the base does not make a short head whole, because the head
  // is what the gate matches against the commit being merged.
  const shortHeadWithBase = run({ body: `Reviewed-by: reviewer-a, head ${HEAD.slice(0, 9)}, base ${BASE}\n`, requireSignatures: 1 });
  check(
    "a nine-character head beside a base is refused the same way",
    shortHeadWithBase.status === 1 && /not forty characters/.test(shortHeadWithBase.output),
    `exit ${shortHeadWithBase.status}: ${shortHeadWithBase.output.trim().slice(0, 300)}`,
  );

  // The other direction, and the reason the head is not enough on its own: a line naming the head
  // and a tree the head does not have used to pass on the head, which made the tree decorative.
  const wrongTree = run({ body: `Reviewed-by: reviewer-a, head ${HEAD}, tree ${MIDDLE}\n`, requireSignatures: 1 });
  check(
    "a full head with a tree the head does not have is refused",
    wrongTree.status === 1 && /a tree that is not the head's/.test(wrongTree.output) && wrongTree.output.includes(HEAD_TREE),
    `exit ${wrongTree.status}: ${wrongTree.output.trim().slice(0, 300)}`,
  );

  // A verdict line carrying `for:` - row 4361. `docs/WORKFLOW.md` says it is refused, and the gate does
  // refuse it, but nothing here drove it: the sentence beside it in the document had a case and this one
  // had none, so a refactor could drop the refusal with every check still green.
  const verdictWithFor = run({ body: `Reviewed-by: reviewer-a, head ${HEAD}, for: diff\n`, requireSignatures: 1 });
  check(
    "a verdict line carrying `for:` is refused, because a signature carries no condition",
    verdictWithFor.status === 1 &&
      /carries `for:`/.test(verdictWithFor.output) &&
      /a field of a refusal/.test(verdictWithFor.output),
    `exit ${verdictWithFor.status}: ${verdictWithFor.output.trim().slice(0, 300)}`,
  );

  // The control: the same line without the clause passes, so the case above is about the clause and not
  // about the shape of the line.
  const verdictWithoutFor = run({ body: `Reviewed-by: reviewer-a, head ${HEAD}\n`, requireSignatures: 1 });
  check(
    "the same line without `for:` passes",
    verdictWithoutFor.status === 0,
    `exit ${verdictWithoutFor.status}: ${verdictWithoutFor.output.trim().slice(0, 300)}`,
  );

  // The control for that case: the same line with the head's own tree still passes, so the rule
  // above refuses the contradiction and not the shape.
  const headAndTree = run({ body: `Reviewed-by: reviewer-a, head ${HEAD}, tree ${HEAD_TREE}\n`, requireSignatures: 1 });
  check(
    "a full head beside the head's own tree passes",
    headAndTree.status === 0 && headAndTree.output.includes("reviewed tree"),
    `exit ${headAndTree.status}: ${headAndTree.output.trim().slice(0, 300)}`,
  );

  const fenced = run({ body: "For example:\n```\nReviewed-by: reviewer-a, tree " + HEAD_TREE + "\n```\n" });
  check(
    "a verdict inside a fenced code block is not a verdict",
    fenced.status === 1 && /no verdict line/.test(fenced.output),
    `exit ${fenced.status}: ${fenced.output.trim().slice(0, 300)}`
  );

  const fencedBesideReal = run({
    body: "```\nReviewed-by: reviewer-a, tree " + MIDDLE + "\n```\nReviewed-by: reviewer-b, head " + HEAD + "\n",
    requireSignatures: 1,
  });
  check(
    "a real verdict beside a quoted one passes on the real one",
    fencedBesideReal.status === 0 && fencedBesideReal.output.includes("reviewer-b"),
    `exit ${fencedBesideReal.status}: ${fencedBesideReal.output.trim().slice(0, 300)}`
  );

  const indentedBlock = run({ body: "For example:\n\n    Reviewed-by: reviewer-a, tree " + HEAD_TREE + "\n" });
  check(
    "a verdict indented as a code block is refused, and the refusal says the line must not be indented",
    indentedBlock.status === 1 && /must not be indented/.test(indentedBlock.output) && indentedBlock.output.includes(HEAD_TREE),
    `exit ${indentedBlock.status}: ${indentedBlock.output.trim().slice(0, 300)}`
  );

  const listContinuation = run({ body: "- the reviewer wrote:\n    Reviewed-by: reviewer-a, head " + HEAD + "\n" });
  check(
    "a verdict indented as a list continuation is refused the same way",
    listContinuation.status === 1 && /must not be indented/.test(listContinuation.output),
    `exit ${listContinuation.status}: ${listContinuation.output.trim().slice(0, 300)}`
  );

  const tabIndented = run({ body: "Quoted:\n\tReviewed-by: reviewer-a, head " + HEAD + "\n" });
  check(
    "a verdict indented with a tab is refused",
    tabIndented.status === 1 && /must not be indented/.test(tabIndented.output),
    `exit ${tabIndented.status}: ${tabIndented.output.trim().slice(0, 300)}`
  );

  const indentedBesideReal = run({ body: "    Reviewed-by: reviewer-a, tree " + HEAD_TREE + "\nReviewed-by: reviewer-b, head " + HEAD + "\n", requireSignatures: 1 });
  check(
    "a real verdict at the left margin passes beside an indented one",
    indentedBesideReal.status === 0 && indentedBesideReal.output.includes("reviewer-b"),
    `exit ${indentedBesideReal.status}: ${indentedBesideReal.output.trim().slice(0, 300)}`
  );

  const spaceThenTab = run({ body: " \tReviewed-by: reviewer-a, head " + HEAD + "\n" });
  check(
    "a verdict indented by a space and a tab is refused, because a tab advances to column four",
    spaceThenTab.status === 1 && /must not be indented/.test(spaceThenTab.output),
    `exit ${spaceThenTab.status}: ${spaceThenTab.output.trim().slice(0, 300)}`
  );

  const twoSpacesThenTab = run({ body: "  \tReviewed-by: reviewer-a, head " + HEAD + "\n" });
  check(
    "a verdict indented by two spaces and a tab is refused the same way",
    twoSpacesThenTab.status === 1 && /must not be indented/.test(twoSpacesThenTab.output),
    `exit ${twoSpacesThenTab.status}: ${twoSpacesThenTab.output.trim().slice(0, 300)}`
  );

  const unclosedFence = run({ body: "Quoted:\n```\nReviewed-by: reviewer-a, head " + HEAD + "\n" });
  check(
    "a verdict after a fence that is never closed is refused, and the refusal names the fence",
    unclosedFence.status === 1 && /never closed/.test(unclosedFence.output),
    `exit ${unclosedFence.status}: ${unclosedFence.output.trim().slice(0, 300)}`
  );

  const twoSpaces = run({ body: "  Reviewed-by: reviewer-a, head " + HEAD + "\n", requireSignatures: 1 });
  check(
    "a line indented by two spaces still counts, which is the edge the four-space rule does not reach",
    twoSpaces.status === 0,
    `exit ${twoSpaces.status}: ${twoSpaces.output.trim().slice(0, 300)}`
  );

  const moved = run({ body: `Reviewed-by: reviewer-a, tree ${HEAD}\n`, head: MIDDLE });
  check("the same verdict is stopped once the head has moved back, for the same missing base", moved.status === 2 && /names a head and no base/.test(moved.output), `exit ${moved.status}: ${moved.output.trim().slice(0, 300)}`);

  // The fixture's own premise, checked rather than assumed: the replay is a different commit and a
  // different tree carrying the same diff. If this is not so, every case below measures nothing.
  check(
    "the fixture's replay is a new commit and a new tree with the same patch-id",
    REPLAY_HEAD !== CUT_HEAD && REPLAY_TREE !== CUT_TREE && REPLAY_PATCH_ID === CUT_PATCH_ID && CHANGED_PATCH_ID !== CUT_PATCH_ID,
    `cut ${CUT_HEAD}/${CUT_TREE}/${CUT_PATCH_ID}, replay ${REPLAY_HEAD}/${REPLAY_TREE}/${REPLAY_PATCH_ID}, changed ${CHANGED_HEAD}/${CHANGED_PATCH_ID}`
  );

  // The positive case, and it has to be shown sensitive before it counts: a replay whose diff is
  // the one signed passes, and the same replay beside one different unchanged line does not.
  const replaySigned = run({
    body: `Reviewed-by: reviewer-a, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: REPLAY_HEAD,
    requireSignatures: 1,
    commits: [MOVED_BASE, REPLAY_HEAD],
    headTree: REPLAY_TREE,
    base: MOVED_BASE,
    cwd: repo,
  });
  check(
    "a line naming the signed head and base passes on a replay that moved only the base",
    replaySigned.status === 0 && /compared to the diff being merged/.test(replaySigned.output),
    `exit ${replaySigned.status}: ${replaySigned.output.trim().slice(0, 400)}`
  );
  const replayPerturbed = run({
    body: `Reviewed-by: reviewer-a, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: PERTURBED_HEAD,
    commits: [MOVED_BASE, PERTURBED_HEAD],
    headTree: git(["rev-parse", `${PERTURBED_HEAD}^{tree}`]),
    base: MOVED_BASE,
    cwd: repo,
  });
  check(
    "and the same line is refused when only the code beside the change differs, which is the anchor being read",
    replayPerturbed.status === 1 && /beside/.test(replayPerturbed.output),
    `exit ${replayPerturbed.status}: ${replayPerturbed.output.trim().slice(0, 400)}`
  );
  const insertElsewhere = run({
    body: `Reviewed-by: reviewer-a, head ${INSERT_FIRST}, base ${BLOCKS_BASE}\n`,
    head: INSERT_SECOND,
    commits: [BLOCKS_BASE, INSERT_SECOND],
    headTree: git(["rev-parse", `${INSERT_SECOND}^{tree}`]),
    base: BLOCKS_BASE,
    cwd: repo,
  });
  check(
    "the same line inserted in a different block of the same file is refused",
    insertElsewhere.status === 1 && /beside/.test(insertElsewhere.output),
    `exit ${insertElsewhere.status}: ${insertElsewhere.output.trim().slice(0, 400)}`
  );

  const pairElsewhere = run({
    body: `Reviewed-by: reviewer-a, head ${PAIR_ONE}, base ${PAIR_BASE}\n`,
    head: PAIR_TWO,
    commits: [PAIR_BASE, PAIR_TWO],
    headTree: git(["rev-parse", `${PAIR_TWO}^{tree}`]),
    base: PAIR_BASE,
    cwd: repo,
  });
  check(
    "a block inserted where the line before it is the same as its twin's is refused, which is the run anchor doing its work",
    pairElsewhere.status === 1 && /beside/.test(pairElsewhere.output),
    `exit ${pairElsewhere.status}: ${pairElsewhere.output.trim().slice(0, 400)}`
  );

  // A landing that carries a file the signed diff did not. The file-set arm is the only one that can
  // catch it: the run comparison walks the files the signed diff names, so a file the landing added
  // is invisible to every arm below it. The branch is built here because no other commit in this
  // fixture adds one, which is exactly why the arm had no case.
  //
  // What this arm still cannot separate, said here because a fixture whose arms all look driven is a
  // reason not to go back to the header where these limits live:
  //   - two runs with identical lines and identical neighbours in one file: a change that moves
  //     between them passes, because every part the comparison reads is equal;
  //   - blank lines are not anchors (diffParts records only non-blank context), so two runs whose
  //     only neighbour is a blank line read alike.
  git(["checkout", "-q", "-B", "adds-a-file", MOVED_BASE]);
  git(["checkout", CUT_HEAD, "--", "f.txt"]);
  writeFileSync(join(repo, "sneaky.txt"), "nobody signed this\n");
  const ADDED_FILE_HEAD = commitAll("the cut, replayed, with a file the cut never carried");
  const addedFile = run({
    body: `Reviewed-by: reviewer-a, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: ADDED_FILE_HEAD,
    commits: [MOVED_BASE, ADDED_FILE_HEAD],
    headTree: git(["rev-parse", `${ADDED_FILE_HEAD}^{tree}`]),
    base: MOVED_BASE,
    cwd: repo,
  });
  check(
    "a landing that carries a file the signed diff did not is refused, naming both file sets",
    addedFile.status === 1 &&
      /the file sets differ/.test(addedFile.output) &&
      /signed f\.txt against landing f\.txt, sneaky\.txt/.test(addedFile.output),
    `exit ${addedFile.status}: ${addedFile.output.trim().slice(0, 400)}`
  );

  // The same set difference in the other direction: a cut that touches two files, and a landing that
  // carries one of them. Written as its own case because "the set comparison covers both directions"
  // is a claim about the code, and this is the only thing that can settle it.
  git(["checkout", "-q", "-B", "two-files", MOVED_BASE]);
  writeFileSync(join(repo, "f.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(repo, "g.txt"), "alpha\nBETA\n");
  const TWO_FILE_HEAD = commitAll("the cut, touching two files");
  git(["checkout", "-q", "-B", "one-file", MOVED_BASE]);
  writeFileSync(join(repo, "f.txt"), "one\nTWO\nthree\n");
  const ONE_FILE_HEAD = commitAll("the same cut with one of the two files missing");
  const droppedFile = run({
    body: `Reviewed-by: reviewer-a, head ${TWO_FILE_HEAD}, base ${MOVED_BASE}\n`,
    head: ONE_FILE_HEAD,
    commits: [MOVED_BASE, ONE_FILE_HEAD],
    headTree: git(["rev-parse", `${ONE_FILE_HEAD}^{tree}`]),
    base: MOVED_BASE,
    cwd: repo,
  });
  check(
    "a landing that drops a file the signed diff carried is refused, naming both file sets",
    droppedFile.status === 1 && /signed f\.txt, g\.txt against landing f\.txt/.test(droppedFile.output),
    `exit ${droppedFile.status}: ${droppedFile.output.trim().slice(0, 400)}`
  );

  const byPatchId = run({
    body: `Reviewed-by: reviewer-a, patch-id ${CUT_PATCH_ID}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    base: CUT_BASE,
    cwd: repo,
    requireSignatures: 1,
  });
  check(
    "a line carrying only the cut's patch-id is admitted, because the id is the claim the gate can compare",
    byPatchId.status === 0 && /reviewed the diff whose patch-id is/.test(byPatchId.output),
    `exit ${byPatchId.status}: ${byPatchId.output.trim().slice(0, 400)}`
  );

  // Row 4338: the label was free text, so a line signed with an author of the pull counted as one of
  // the two distinct reviewers - the gate's own run on #3099 returned "2 distinct reviewer(s) signed"
  // with the author's own name as one of them. The commits here carry the name `gate fixture`, which
  // is the identity the rule reads.
  const authorLine = run({
    body: `Reviewed-by: gate fixture, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    base: CUT_BASE,
    cwd: repo,
    requireSignatures: 2,
  });
  check(
    "refuses a label naming an author of this pull, and counts it as no reviewer at all",
    authorLine.status === 1 &&
      /names an author of this pull/.test(authorLine.output) &&
      /carries 0 distinct reviewer\(s\)/.test(authorLine.output),
    `exit ${authorLine.status}: ${authorLine.output.trim().slice(0, 400)}`
  );

  // The same line beside two lanes that are not identities on the pull: the count is two, and the
  // refused line is named rather than silently dropped, so a green run says what it did not count.
  const authorBesideTwo = run({
    body:
      `Reviewed-by: reviewer-a, head ${CUT_HEAD}, base ${CUT_BASE}\n` +
      `Reviewed-by: reviewer-b, head ${CUT_HEAD}, base ${CUT_BASE}\n` +
      `Reviewed-by: gate fixture, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    base: CUT_BASE,
    cwd: repo,
    requireSignatures: 2,
  });
  check(
    "counts the two lanes when the author's line sits beside them, and says the author's line was not counted",
    authorBesideTwo.status === 0 &&
      /2 distinct reviewer\(s\) signed/.test(authorBesideTwo.output) &&
      /name an author or committer of this pull, so they are not signatures/.test(authorBesideTwo.output),
    `exit ${authorBesideTwo.status}: ${authorBesideTwo.output.trim().slice(0, 500)}`
  );

  const doubleSpaced = run({
    body: `Reviewed-by: gate fixture, head ${DOUBLE_SPACE_HEAD}, base ${CUT_BASE}\n`,
    head: DOUBLE_SPACE_HEAD,
    // Only the two-space commit, and on purpose: CUT_BASE is authored by `gate fixture` with one
    // space, so listing it would put the single-space spelling in the identity set and the case would
    // pass with no normalisation at all - which is what the first version of this case did.
    commits: [DOUBLE_SPACE_HEAD],
    headTree: DOUBLE_SPACE_TREE,
    base: CUT_BASE,
    cwd: repo,
    requireSignatures: 2,
  });
  check(
    "refuses a label written with one space against an author whose commit carries two",
    doubleSpaced.status === 1 && /names an author of this pull/.test(doubleSpaced.output),
    `exit ${doubleSpaced.status}: ${doubleSpaced.output.trim().slice(0, 400)}`
  );

  // An empty commits file is a legitimate caller shape - the workflow writes the list with
  // `git rev-list <base>..pr-head`, which is empty for a branch with no commits ahead of its base -
  // so the gate says the identity rule did not run rather than refusing the pull for it.
  const noCommits = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\n`,
    commits: [],
    requireSignatures: 1,
  });
  // Matched case-insensitively, because the sentence's capital is decided by where it sits: it used to
  // open a stdout line of its own, and it now closes the OK line, so the same words start a sentence.
  // This check is about the fact being said, not about the letter it starts with - the cut that moved
  // the sentence redded here on the capital alone.
  check(
    "says the identity rule did not run when the commits file names no commits, rather than counting in silence",
    noCommits.status === 0 &&
      /the commits file named no commits, so no label was checked against an author of this pull/i.test(noCommits.output),
    `exit ${noCommits.status}: ${noCommits.output.trim().slice(0, 400)}`
  );

  // Row 4338's v4, and the three spellings that have to be told apart. The money lane proved the
  // hole rather than arguing it: it changed one input in the author case below from
  // `Reviewed-by: gate fixture` to `Reviewed-by: gate fixture, money lane`, ran the harness, and the
  // case failed with "fewer signatures than this cut requires" - the gate never said "names an
  // author of this pull", it counted the line and came up one short.
  const authorWithALane = run({
    body: `Reviewed-by: gate fixture, money lane, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    base: CUT_BASE,
    cwd: repo,
    requireSignatures: 2,
  });
  check(
    "refuses the author's own name when a lane follows it, and says so rather than coming up short",
    authorWithALane.status === 1 &&
      /names an author of this pull/.test(authorWithALane.output) &&
      /carries 0 distinct reviewer\(s\)/.test(authorWithALane.output),
    `exit ${authorWithALane.status}: ${authorWithALane.output.trim().slice(0, 400)}`
  );

  // A person's git name can carry a comma. Matching the first segment first would split `Doe, John`
  // into `doe` and miss the whole-label match, so this spelling is the one that made the one-line
  // fix wrong.
  const commaName = run({
    body: `Reviewed-by: Doe, John, head ${COMMA_NAME_HEAD}, base ${CUT_BASE}\n`,
    head: COMMA_NAME_HEAD,
    commits: [COMMA_NAME_HEAD],
    headTree: COMMA_NAME_TREE,
    base: CUT_BASE,
    cwd: repo,
    requireSignatures: 2,
  });
  check(
    "refuses an author whose own name carries a comma",
    commaName.status === 1 && /names an author of this pull/.test(commaName.output),
    `exit ${commaName.status}: ${commaName.output.trim().slice(0, 400)}`
  );

  // And a lane whose first segment is nobody on the pull still counts: the rule refuses identities,
  // not commas.
  const laneLabel = run({
    body:
      `Reviewed-by: second line, non-money lane, head ${CUT_HEAD}, base ${CUT_BASE}\n` +
      `Reviewed-by: reviewer-b, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    base: CUT_BASE,
    cwd: repo,
    requireSignatures: 2,
  });
  check(
    "admits a lane label whose first segment is nobody on the pull",
    laneLabel.status === 0 && /2 distinct reviewer\(s\) signed/.test(laneLabel.output),
    `exit ${laneLabel.status}: ${laneLabel.output.trim().slice(0, 400)}`
  );

  const replayedByPatchId = run({
    body: `Reviewed-by: reviewer-a, patch-id ${CUT_PATCH_ID}\n`,
    head: REPLAY_HEAD,
    commits: [MOVED_BASE, REPLAY_HEAD],
    headTree: REPLAY_TREE,
    base: MOVED_BASE,
    requireSignatures: 1,
    cwd: repo,
  });
  check(
    "the same line still passes on a replay, which is the tax it exists to remove",
    replayedByPatchId.status === 0 && /reviewed the diff whose patch-id is/.test(replayedByPatchId.output),
    `exit ${replayedByPatchId.status}: ${replayedByPatchId.output.trim().slice(0, 400)}`
  );

  const replayedByTree = run({
    body: `Reviewed-by: reviewer-a, tree ${CUT_TREE}\n`,
    head: REPLAY_HEAD,
    commits: [MOVED_BASE, REPLAY_HEAD],
    headTree: REPLAY_TREE,
    base: MOVED_BASE,
    cwd: repo,
  });
  check(
    "and the tree verdict on that same replay is refused, which is the cost the patch-id removes",
    replayedByTree.status === 1,
    `exit ${replayedByTree.status}: ${replayedByTree.output.trim().slice(0, 300)}`
  );

  // The same refusal where the gate CAN do the arithmetic: it prints the cut's own patch-id and
  // says what a line carrying it would do, so a reader whose diff is unchanged is not sent back to
  // review something that has not moved.
  const staleWithBase = run({
    body: `Reviewed-by: reviewer-a, tree ${CUT_BASE}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: git(["rev-parse", `${CUT_HEAD}^{tree}`]),
    base: CUT_BASE,
    cwd: repo,
  });
  check(
    "a stale tree with no base is stopped rather than told an id would fix it",
    staleWithBase.status === 2 && /names a head and no base/.test(staleWithBase.output) && !/This cut's patch-id is/.test(staleWithBase.output),
    `exit ${staleWithBase.status}: ${staleWithBase.output.trim().slice(0, 400)}`,
  );

  const changed = run({
    body: `Reviewed-by: reviewer-a, head ${CUT_HEAD}, base ${CUT_BASE}\n`,
    head: CHANGED_HEAD,
    commits: [MOVED_BASE, CHANGED_HEAD],
    headTree: git(["rev-parse", `${CHANGED_HEAD}^{tree}`]),
    base: MOVED_BASE,
    cwd: repo,
  });
  check(
    "a line naming a head and base is refused when the diff being merged changed, and the reason names what differs",
    changed.status === 1 && /not the diff this verdict names/.test(changed.output) && /differ/.test(changed.output),
    `exit ${changed.status}: ${changed.output.trim().slice(0, 400)}`
  );

  const noBase = run({
    body: `Reviewed-by: reviewer-a, head ${MIDDLE}, base ${CUT_BASE}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    cwd: repo,
  });
  check(
    "a line the gate cannot reconstruct is stopped, and the stop says why the gate could not compute",
    noBase.status === 2 && /no base was given/.test(noBase.output),
    `exit ${noBase.status}: ${noBase.output.trim().slice(0, 400)}`
  );

  // The two-dot case is deleted rather than migrated: it tested an id computed over a base the cut
  // does not contain, and the gate no longer compares ids at all. The shape it described - a body
  // naming an id from the wrong range - is now the same stop as any other line carrying no base.

  const prefix = run({
    body: `Reviewed-by: reviewer-a, patch-id ${CUT_PATCH_ID.slice(0, 7)}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    base: CUT_BASE,
    cwd: repo,
  });
  check(
    "a prefix of the cut's patch-id is refused, because the id is compared whole and never by prefix",
    prefix.status === 1 && /not the diff being merged/.test(prefix.output),
    `exit ${prefix.status}: ${prefix.output.trim().slice(0, 400)}`
  );
  const baseIsHead = run({
    body: `Reviewed-by: reviewer-a, head ${MIDDLE}, base ${CUT_BASE}\n`,
    head: CUT_HEAD,
    commits: [CUT_BASE, CUT_HEAD],
    headTree: CUT_TREE,
    base: CUT_HEAD,
    cwd: repo,
  });
  check(
    "a base that is the head itself is stopped by name, because that is what a rebase merge leaves",
    baseIsHead.status === 2 && /same commit/.test(baseIsHead.output) && /rebase merge/.test(baseIsHead.output),
    `exit ${baseIsHead.status}: ${baseIsHead.output.trim().slice(0, 400)}`
  );
  // The hole this cut closes. A lane writes `head <H>` on one line and `patch-id <P>` on the next,
  // which is what every lane actually writes; the two shas differ, so a dedupe on (reviewer, sha)
  // counted one reviewer twice and `--require-signatures 2` passed on a single review. The count
  // has to be of distinct NAMES, which is the most a body-only gate can mean.
  const oneReviewerTwoLines = run({
    body: "## Review\nReviewed-by: reviewer-a, head " + CUT_HEAD + "\nReviewed-by: reviewer-a, head " + CUT_HEAD + ", base " + CUT_BASE + "\n",
    base: CUT_BASE,
    head: CUT_HEAD,
    headTree: CUT_TREE,
    commits: [CUT_BASE, CUT_HEAD],
    requireSignatures: 2,
    cwd: repo,
  });
  check(
    "two lines by one reviewer do not count as two signatures",
    oneReviewerTwoLines.status === 1 && /fewer signatures/.test(oneReviewerTwoLines.output) && /1 distinct reviewer/.test(oneReviewerTwoLines.output),
    `exit ${oneReviewerTwoLines.status}: ${oneReviewerTwoLines.output.trim().slice(0, 400)}`
  );

  const twoReviewers = run({
    body: "## Review\nReviewed-by: reviewer-a, head " + CUT_HEAD + "\nReviewed-by: reviewer-b, head " + CUT_HEAD + ", base " + CUT_BASE + "\n",
    base: CUT_BASE,
    head: CUT_HEAD,
    headTree: CUT_TREE,
    commits: [CUT_BASE, CUT_HEAD],
    requireSignatures: 2,
    cwd: repo,
  });
  check(
    "two lines by two reviewers do count as two signatures, and the success line names both",
    twoReviewers.status === 0 && /reviewer-a, reviewer-b/.test(twoReviewers.output) && /2 distinct reviewer/.test(twoReviewers.output),
    `exit ${twoReviewers.status}: ${twoReviewers.output.trim().slice(0, 400)}`
  );

  // The default and the supplied count, pinned in both directions: with no flag a one-signature body
  // is refused, and with the flag at one the same body passes. Before this cut the first of these
  // passed, which is what made the default invisible.
  const defaultIsTwo = run({ body: "Reviewed-by: reviewer-a, head " + HEAD + "\n" });
  check(
    "with no flag a one-signature body is refused, and the refusal says the cut requires two",
    defaultIsTwo.status === 1 &&
      /fewer signatures/.test(defaultIsTwo.output) &&
      /--require-signatures 2 and the body carries 1 distinct reviewer/.test(defaultIsTwo.output),
    `exit ${defaultIsTwo.status}: ${defaultIsTwo.output.trim().slice(0, 300)}`
  );
  const suppliedOne = run({ body: "Reviewed-by: reviewer-a, head " + HEAD + "\n", requireSignatures: 1 });
  check(
    "with the flag at one the same body passes, so the default is a default and not a rule",
    suppliedOne.status === 0,
    `exit ${suppliedOne.status}: ${suppliedOne.output.trim().slice(0, 300)}`
  );

  // The refusal, pinned case by case. Every one of these used to resolve to one and pass, which is why
  // the block that refuses them could be deleted without the suite noticing. Each asserts exit 2 and
  // the quoted value it read, because the value is what the caller has to fix.
  const refusal = (label, extra, expected) => {
    const result = run({ body: "Reviewed-by: reviewer-a, head " + HEAD + "\n", extra });
    check(label, result.status === 2 && result.output.includes(expected), `exit ${result.status}: ${result.output.trim().slice(0, 300)}`);
  };
  refusal("a count that is not a number is stopped, naming the value it read", ["--require-signatures", "two"], '"two"');
  refusal("a count of zero is stopped, naming the value it read", ["--require-signatures", "0"], '"0"');
  refusal("a negative count is stopped, naming the value it read", ["--require-signatures", "-1"], '"-1"');
  refusal("a fractional count is stopped, naming the value it read", ["--require-signatures", "1.5"], '"1.5"');
  refusal(
    "a flag followed by another flag is stopped, naming that flag rather than blaming the body",
    ["--require-signatures", "--body-file"],
    '"--body-file"'
  );
  refusal(
    "a flag with nothing after it is stopped, naming the empty value rather than reading the default",
    ["--require-signatures"],
    '""'
  );

  // The asymmetry, stated as a case: a stale tree is forgiven only when a patch-id on the line
  // matches the cut. With no patch-id named, a stale tree still refuses - that is the behaviour
  // before this change and it does not move.
  const staleTreeNoPatchId = run({ body: "## Review\nReviewed-by: reviewer-a, tree " + MIDDLE + "\n" });
  check(
    "a stale tree with no base is stopped, the same as any other line the gate cannot reconstruct",
    staleTreeNoPatchId.status === 2 && /names a head and no base/.test(staleTreeNoPatchId.output),
    `exit ${staleTreeNoPatchId.status}: ${staleTreeNoPatchId.output.trim().slice(0, 300)}`
  );

  // The widening: several fields on one line, in any order, with the range fields accepted and
  // ignored - and a line that names only a range refused by name rather than counted as nothing.
  const manyFields = run({
    body: "## Review\nReviewed-by: reviewer-a, patch-id " + CUT_PATCH_ID + ", base " + CUT_BASE + ", range " + CUT_BASE + ".." + CUT_HEAD + "\n",
    base: CUT_BASE,
    head: CUT_HEAD,
    headTree: CUT_TREE,
    commits: [CUT_BASE, CUT_HEAD],
    requireSignatures: 1,
    cwd: repo,
  });
  check(
    "one line carrying a patch-id and range fields passes on the patch-id",
    manyFields.status === 0 && /patch-id/.test(manyFields.output),
    `exit ${manyFields.status}: ${manyFields.output.trim().slice(0, 300)}`
  );

  const rangeOnly = run({ body: "## Review\nReviewed-by: reviewer-a, base " + CUT_BASE + "\n", base: CUT_BASE, head: CUT_HEAD, headTree: CUT_TREE, commits: [CUT_BASE, CUT_HEAD] });
  check(
    "a line naming only a base is refused by name",
    rangeOnly.status === 1 && /names only a base or a range/.test(rangeOnly.output),
    `exit ${rangeOnly.status}: ${rangeOnly.output.trim().slice(0, 300)}`
  );

  // A refusal about something this pull no longer carries used to be dropped: it named neither the
  // head being merged nor the diff's patch-id, so it sat in neither list and a body carrying a live
  // objection passed. That is the shape a rework takes - the refused head is force-pushed away and the
  // new one is signed - so the drop is the case the refusal was written for, not an edge of it.
  const droppedRefusal = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, head ${MIDDLE} (the objection this pull answers)\n`,
    requireSignatures: 1,
  });
  check(
    "a refusal naming a head this pull does not carry is refused rather than dropped",
    droppedRefusal.status === 1 && /names something that is not this cut/.test(droppedRefusal.output) && droppedRefusal.output.includes(MIDDLE),
    `exit ${droppedRefusal.status}: ${droppedRefusal.output.trim().slice(0, 500)}`,
  );

  const clearedRefusal = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, head ${MIDDLE} (the objection this pull answers)\nSuperseded: head ${MIDDLE}\n`,
    requireSignatures: 1,
  });
  check(
    "the same refusal passes once the body says it was superseded, and stays as the record",
    clearedRefusal.status === 0,
    `exit ${clearedRefusal.status}: ${clearedRefusal.output.trim().slice(0, 500)}`,
  );

  const clearedPatch = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, patch-id ${BASE} (the objection this pull answers)\nSuperseded: patch-id ${BASE}\n`,
    requireSignatures: 1,
  });
  check(
    "a refusal naming another diff is cleared by naming that patch-id",
    clearedPatch.status === 0,
    `exit ${clearedPatch.status}: ${clearedPatch.output.trim().slice(0, 500)}`,
  );

  const clearingNamesAnother = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, head ${MIDDLE} (the objection this pull answers)\nSuperseded: head ${BASE}\n`,
  });
  check(
    "a superseded line naming something else clears nothing",
    clearingNamesAnother.status === 1 && /names something that is not this cut/.test(clearingNamesAnother.output),
    `exit ${clearingNamesAnother.status}: ${clearingNamesAnother.output.trim().slice(0, 500)}`,
  );

  const clearingOnTheLandingHead = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, head ${HEAD} (still wrong)\nSuperseded: head ${HEAD}\n`,
  });
  check(
    "a refusal about the head being merged blocks whatever clearing sits beside it",
    clearingOnTheLandingHead.status === 1 && /refused this head/.test(clearingOnTheLandingHead.output),
    `exit ${clearingOnTheLandingHead.status}: ${clearingOnTheLandingHead.output.trim().slice(0, 500)}`,
  );

  // A refusal with no field at all is the easiest one to write by accident and the hardest to notice:
  // it parses to nothing, so it sat in the "did not parse" note beside a gate that passed. A refusal
  // that names nothing blocks nothing, and a refusal that blocks nothing reads as one that was
  // answered.
  const fieldlessRefusal = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b\n`,
    requireSignatures: 1,
  });
  check(
    "a refusal naming no head, tree or patch-id is refused rather than noted",
    fieldlessRefusal.status === 1 && /names nothing this gate can match/.test(fieldlessRefusal.output),
    `exit ${fieldlessRefusal.status}: ${fieldlessRefusal.output.trim().slice(0, 500)}`,
  );

  // The rule stops at refusals. A signature line that does not parse is still a note rather than a
  // failure, because a signature that names nothing simply does not count, and the count is where it
  // is answered. The note itself goes to stderr and this helper captures stdout on a pass, so the case
  // pins the outcome - a green run - and the absence of the refusal the rule gives refusals.
  const fieldlessSignature = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nReviewed-by: reviewer-b\n`,
    requireSignatures: 1,
  });
  check(
    "a signature line naming nothing is still a note rather than a failure",
    fieldlessSignature.status === 0 && !/names nothing this gate can match/.test(fieldlessSignature.output),
    `exit ${fieldlessSignature.status}: ${fieldlessSignature.output.trim().slice(0, 500)}`,
  );

  const quotedClearing = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, head ${MIDDLE} (the objection this pull answers)\n    Superseded: head ${MIDDLE}\n`,
  });
  check(
    "an indented superseded line is a quotation and clears nothing",
    quotedClearing.status === 1 && /names something that is not this cut/.test(quotedClearing.output),
    `exit ${quotedClearing.status}: ${quotedClearing.output.trim().slice(0, 500)}`,
  );

  // The word on the clearing is load-bearing: matching the value alone cleared a refusal about a
  // commit with a line claiming a diff was superseded.
  const wrongWord = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, head ${MIDDLE} (the objection this pull answers)\nSuperseded: patch-id ${MIDDLE}\n`,
  });
  check(
    "a clearing under the wrong field word does not clear the refusal",
    wrongWord.status === 1 && /names something that is not this cut/.test(wrongWord.output),
    `exit ${wrongWord.status}: ${wrongWord.output.trim().slice(0, 500)}`,
  );

  const halfNamed = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, head ${MIDDLE}, tree ${BASE} (two fields)\nSuperseded: head ${MIDDLE}\n`,
  });
  check(
    "a refusal naming two fields needs both named to be cleared",
    halfNamed.status === 1 && /names something that is not this cut/.test(halfNamed.output),
    `exit ${halfNamed.status}: ${halfNamed.output.trim().slice(0, 500)}`,
  );

  // A refusal that quotes the landing head under `tree` is about this cut, and a clearing under the
  // same word cannot clear it: the position of the field was the last place the hole could hide.
  const treeCarriesHead = run({
    body: `Reviewed-by: reviewer-a, head ${HEAD}\nRefused-by: reviewer-b, tree ${HEAD} (the wrong word)\nSuperseded: tree ${HEAD}\n`,
  });
  check(
    "a refusal carrying the landing head in its tree field blocks, and a clearing cannot answer it",
    treeCarriesHead.status === 1 && /refused this head/.test(treeCarriesHead.output),
    `exit ${treeCarriesHead.status}: ${treeCarriesHead.output.trim().slice(0, 500)}`,
  );

  // THE COMMENTS. A reviewer posts the verdict as a comment and the gate reads it, because the
  // alternative was a person copying lines into the body by hand - which is a chance to paste the
  // wrong coordinates into the artefact the gate trusts, and it happened repeatedly.
  const commentOnly = run({
    body: "## What\nA change whose review line is in a comment.\n",
    requireSignatures: 1,
    comments: [{ author: { login: "zeyusss" }, authorAssociation: "OWNER", body: `Reviewed-by: reviewer-a, head ${HEAD}\n` }],
  });
  check(
    "a verdict posted as a comment passes",
    commentOnly.status === 0 && /reviewer-a reviewed head commit/.test(commentOnly.output),
    `exit ${commentOnly.status}: ${commentOnly.output.trim().slice(0, 500)}`,
  );

  // The same pull with the same comments handed over, minus the line: the refusal has to name both
  // places, or a reader who signed in a comment is told to look at a body that was never the problem.
  const nowhere = run({
    body: "## What\nA change with no verdict anywhere.\n",
    comments: [{ author: { login: "zeyusss" }, authorAssociation: "OWNER", body: "Looks good to me.\n" }],
  });
  check(
    "a verdict in neither the body nor a comment is refused, naming both",
    nowhere.status === 1 && /body or in a comment from the write set/.test(nowhere.output),
    `exit ${nowhere.status}: ${nowhere.output.trim().slice(0, 500)}`,
  );

  // The line means the same thing in a comment as in the body, so a comment naming an older commit
  // is refused for the same reason a body line naming one is: the content it signed has moved.
  // The line means the same thing in a comment as in the body, so a comment naming a patch-id that
  // is not the diff being merged is refused exactly as a body line naming one is.
  const staleComment = run({
    body: "## What\nA change whose review line names a different diff.\n",
    head: REPLAY_HEAD,
    headTree: REPLAY_TREE,
    commits: [MOVED_BASE, REPLAY_HEAD],
    base: MOVED_BASE,
    requireSignatures: 1,
    cwd: repo,
    comments: [{ author: { login: "zeyusss" }, authorAssociation: "OWNER", body: `Reviewed-by: reviewer-a, head ${CUT_HEAD}\n` }],
  });
  check(
    "a comment naming a head that is not the one being merged is refused like a body line naming one",
    staleComment.status === 1,
    `exit ${staleComment.status}: ${staleComment.output.trim().slice(0, 500)}`,
  );

  // The same shape with the field the sentence in `docs/WORKFLOW.md` names, and asserted on the
  // message rather than on the exit code. `staleComment` above asserts only `status === 1`, which
  // passes on any refusal at all - so the sentence that says a patch-id line naming a different diff
  // fails with this message had nothing that would notice if the refusal or its wording changed.
  // The id it names is a commit sha, which is a well-formed field and cannot be the id the gate
  // computes for this diff, so the comparison is what refuses it.
  const wrongPatchId = run({
    body: "## What\nA change whose review line names a patch-id that is not this diff.\n",
    head: REPLAY_HEAD,
    headTree: REPLAY_TREE,
    commits: [MOVED_BASE, REPLAY_HEAD],
    base: MOVED_BASE,
    requireSignatures: 1,
    cwd: repo,
    comments: [{ author: { login: "zeyusss" }, authorAssociation: "OWNER", body: `Reviewed-by: reviewer-a, patch-id ${MOVED_BASE}\n` }],
  });
  check(
    "a line naming a patch-id that is not the diff being merged is refused by name",
    wrongPatchId.status === 1 &&
      /a verdict line names a patch-id that is not the diff being merged/.test(wrongPatchId.output),
    `exit ${wrongPatchId.status}: ${wrongPatchId.output.trim().slice(0, 500)}`,
  );

  // The predicate, not the plumbing: anyone who can comment can comment, so a comment counts only
  // from the write set - the same people who could have edited the body the gate already trusts.
  const outsiderComment = run({
    body: "## What\nA change signed only by a commenter outside the write set.\n",
    comments: [{ author: { login: "a-drive-by" }, authorAssociation: "CONTRIBUTOR", body: `Reviewed-by: reviewer-a, head ${HEAD}\n` }],
  });
  check(
    "a comment from outside the write set does not count as a signature",
    outsiderComment.status === 1 && /skipped as outside it/.test(outsiderComment.output),
    `exit ${outsiderComment.status}: ${outsiderComment.output.trim().slice(0, 500)}`,
  );

  // One source at a time: a fence left open in one comment must not swallow the comment after it,
  // which is the bug a concatenated read would have.
  const fencedThenReal = run({
    body: "## What\nA change whose first comment quotes a line and whose second signs it.\n",
    requireSignatures: 1,
    comments: [
      { author: { login: "zeyusss" }, authorAssociation: "OWNER", body: "For example:\n```\n" },
      { author: { login: "zeyusss" }, authorAssociation: "OWNER", body: `Reviewed-by: reviewer-b, head ${HEAD}\n` },
    ],
  });
  check(
    "a fence left open in one comment does not swallow the next comment",
    fencedThenReal.status === 0 && /reviewer-b reviewed head commit/.test(fencedThenReal.output),
    `exit ${fencedThenReal.status}: ${fencedThenReal.output.trim().slice(0, 500)}`,
  );

  // THE LINE THAT SURVIVES A TEST-ONLY COMMIT ON TOP. #2998 was one file of test on a signed cut: the
  // head moved, the tree moved, the diff the reviewers read did not - and the range form failed too,
  // because the range's own diff had changed with the head. A comment naming only the patch-id of the
  // diff reviewed is the shape that survives it, and it is what the decision of 30 Dec asks for.
  const commentPatchIdOnly = run({
    body: "## What\nA change whose reviewer named only the diff they read.\n",
    head: REPLAY_HEAD,
    headTree: REPLAY_TREE,
    commits: [MOVED_BASE, REPLAY_HEAD],
    base: MOVED_BASE,
    requireSignatures: 1,
    cwd: repo,
    comments: [{ author: { login: "zeyusss" }, authorAssociation: "OWNER", body: `Reviewed-by: reviewer-a, patch-id ${CUT_PATCH_ID}\n` }],
  });
  check(
    "a comment naming only the diff's patch-id passes, head and tree unmentioned",
    commentPatchIdOnly.status === 0 && /reviewed the diff whose patch-id is/.test(commentPatchIdOnly.output),
    `exit ${commentPatchIdOnly.status}: ${commentPatchIdOnly.output.trim().slice(0, 500)}`,
  );

  const commentWrongPatchId = run({
    body: "## What\nA change whose reviewer named another diff.\n",
    head: REPLAY_HEAD,
    headTree: REPLAY_TREE,
    commits: [MOVED_BASE, REPLAY_HEAD],
    base: MOVED_BASE,
    requireSignatures: 1,
    cwd: repo,
    comments: [{ author: { login: "zeyusss" }, authorAssociation: "OWNER", body: `Reviewed-by: reviewer-a, patch-id ${CHANGED_PATCH_ID}\n` }],
  });
  check(
    "a comment naming a patch-id that is not the diff being merged is refused, and the refusal names the one it computed",
    commentWrongPatchId.status === 1 && /not the diff being merged/.test(commentWrongPatchId.output) && commentWrongPatchId.output.includes(CUT_PATCH_ID),
    `exit ${commentWrongPatchId.status}: ${commentWrongPatchId.output.trim().slice(0, 500)}`,
  );

  // Handed a comments file it cannot read, the gate refuses rather than reading it as "no comments":
  // a silent empty list is the same defect this input exists to remove, one layer down.
  const brokenComments = run({ body: "## What\nAnything.\n", comments: "{not json" });
  check(
    "a comments file the gate cannot read is a refusal, not an empty list",
    brokenComments.status === 1 && /the comments could not be read/.test(brokenComments.output),
    `exit ${brokenComments.status}: ${brokenComments.output.trim().slice(0, 500)}`,
  );

} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

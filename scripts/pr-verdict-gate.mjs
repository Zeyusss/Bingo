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
// What this gate is NOT, said here so no reader mistakes a green check for more than it is:
//   - It proves a line exists in a body the pull request author can edit. It cannot show
//     that a review happened.
//   - It does not require the reviewer to be anyone other than the author.
//   - It compares a PRE-MERGE head. It cannot see the tree that lands: #1332 was
//     rebase-merged into new objects, and a conflict resolved at merge time can change the
//     tree with no re-check. The line is evidence of a review of a tree that was pushed,
//     not proof about the tree that merges.
//
// It fails closed on all of: no verdict line; a line that mentions Reviewed-by but does not
// parse as a verdict; a sha that is not among the commits this pull request would merge and
// is not the head's tree; a sha that is an older commit of it, which is a verdict on a tree
// that has since moved; and its own inputs being unreadable. A line inside a fenced code
// block is not a verdict: a quoted example must not satisfy a check with no review behind it.
//
// Inputs, all required, none defaulted:
//   --body-file <path>      the pull request body, verbatim
//   --head <sha>            the head commit as the merge will see it
//   --commits-file <path>   the PR's commits, one sha per line
//   --head-tree <sha>       optional: the head commit's tree, so a verdict may name it
//
// Usage: node scripts/pr-verdict-gate.mjs --body-file b.txt --head <sha> --commits-file c.txt [--head-tree <sha>]
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const value = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const bodyFile = value("--body-file") ?? process.env.PR_BODY_FILE;
const head = (value("--head") ?? process.env.PR_HEAD_SHA ?? "").trim().toLowerCase();
const commitsFile = value("--commits-file") ?? process.env.PR_COMMITS_FILE;

const fail = (reason, detail) => {
  console.error(`pr verdict: FAILED - ${reason}`);
  if (detail) console.error(detail);
  process.exit(1);
};

if (!bodyFile || !commitsFile || !head) {
  fail(
    "inputs missing",
    "This gate needs the body, the head sha and the commit list. Without them it cannot tell whether anything was reviewed, so it does not pass."
  );
}
if (!/^[0-9a-f]{7,40}$/.test(head)) fail("the head sha given is not a sha", `got: ${JSON.stringify(head)}`);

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

const VERDICT = /^\s*reviewed-by\s*:\s*(.+?)\s*,?\s*(?:head|tree)\s+([0-9a-fA-F]{7,40})\s*$/i;
const verdicts = [];
let inFence = false;
let mentions = 0;
for (const line of body.split("\n")) {
  // A fenced block is a quotation, not a verdict. An example copied into a body must not
  // satisfy the check - that is the case a reviewer found passing with no review behind it.
  if (/^\s*(```|~~~)/.test(line)) {
    inFence = !inFence;
    continue;
  }
  if (inFence) continue;
  if (/reviewed-by/i.test(line)) mentions += 1;
  const match = line.match(VERDICT);
  if (match) verdicts.push({ reviewer: match[1].trim(), sha: match[2].toLowerCase() });
}

if (verdicts.length === 0) {
  fail(
    "no verdict line in the pull request body",
    mentions > 0
      ? `The body mentions "Reviewed-by" on ${mentions} line(s) outside code blocks, but none reads "Reviewed-by: <name>, head <sha>", so none of them is a verdict this can check.`
      : 'Nothing in the body says who reviewed which head. The body needs a line "Reviewed-by: <agent or name>, head <sha>" naming the head being merged (its commit, or that commit\'s tree).'
  );
}

const inCommits = (sha) => commits.some((c) => c === sha || c.startsWith(sha) || sha.startsWith(c));
const namesHead = (sha) => head === sha || head.startsWith(sha) || sha.startsWith(head);
const namesHeadTree = (sha) => Boolean(headTree) && (headTree === sha || headTree.startsWith(sha) || sha.startsWith(headTree));

const byCommit = verdicts.find((v) => namesHead(v.sha));
const byTree = verdicts.find((v) => namesHeadTree(v.sha));
if (byCommit) {
  console.log(`pr verdict: OK - ${byCommit.reviewer} reviewed head commit ${byCommit.sha}, which is the head being merged (${head}).`);
  process.exit(0);
}
if (byTree) {
  console.log(
    `pr verdict: OK - ${byTree.reviewer} reviewed tree ${byTree.sha}, which is the tree of the head being merged (commit ${head}${headTree ? `, tree ${headTree}` : ""}).`
  );
  process.exit(0);
}

const stale = verdicts.filter((v) => inCommits(v.sha));
if (stale.length > 0) {
  fail(
    "the verdict names a commit that is not the head being merged",
    `Head: ${head}${headTree ? ` (tree ${headTree})` : ""}\n` +
      stale.map((v) => `Verdict: ${v.sha} (${v.reviewer})`).join("\n") +
      "\nThe tree moved after it was reviewed - a force-push or a new commit - so the verdict is stale. Review the head and write a new line."
  );
}

fail(
  "the verdict names neither the head nor its tree",
  verdicts.map((v) => `Verdict: ${v.sha} (${v.reviewer})`).join("\n") +
    `\nHead: ${head}${headTree ? ` (tree ${headTree})` : " (its tree was not given, so a verdict naming a tree could not match)"}` +
    `\nNone of those shas is the head, the head's tree, or one of the ${commits.length} commit(s) this pull request would merge.`
);

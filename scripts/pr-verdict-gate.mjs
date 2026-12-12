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
// A third field, `patch-id`, is for the replay:
//
//   Reviewed-by: <agent or name>, patch-id <40 hex>
//
// On 2026-12-12 twenty-two pull requests landed here, every landing moved master, every moved
// master replayed the queued cuts, and every replay forced both reviewing lanes to re-record a
// line naming a tree whose content neither of them had changed its mind about. A replay that
// changes only the base and the tree leaves the diff alone, so the patch-id is the thing that
// says "this is the content that was read".
//
// The patch-id is the gate's own arithmetic and never a number the body supplies. The gate
// resolves the merge base of --base and --head itself, takes `git diff <merge-base> <head>`, and
// reads the id out of `git patch-id --stable`. Two ways that could have weakened the gate, both of
// which have fooled us once already:
//   - a patch-id computed over a base the branch does not contain. `git diff <master> <head>`
//     two-dot shows master's own newer commits as reversions and reads exactly like a clean diff.
//     So the gate never diffs base..head: it diffs the merge base it resolved to the head, which is
//     the branch's own change and nothing else.
//   - a patch-id it cannot recompute. No base, commits not in this checkout, no merge base, an
//     empty diff, a git that prints nothing readable: a patch-id verdict is refused, and the
//     message says which of those it hit. It is never waved through.
// A patch-id is compared whole. No prefixes, because a shortened patch-id is a number nobody can
// recompute from the line.
//
// What this gate is NOT, said here so no reader mistakes a green check for more than it is:
//   - It proves a line exists in a body the pull request author can edit. It cannot show
//     that a review happened.
//   - It does not require the reviewer to be anyone other than the author.
//   - It compares a PRE-MERGE head. It cannot see the tree that lands: #1332 was
//     rebase-merged into new objects, and a conflict resolved at merge time can change the
//     tree with no re-check. The line is evidence of a review of a tree that was pushed,
//     not proof about the tree that merges.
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
// It fails closed on all of: no verdict line; a line that mentions Reviewed-by but does not
// parse as a verdict; a sha that is not among the commits this pull request would merge and
// is not the head's tree; a sha that is an older commit of it, which is a verdict on a tree
// that has since moved; a patch-id that is not the one the gate computes for this cut, or one it
// cannot compute at all; and its own inputs being unreadable. A line inside a fenced code
// block is not a verdict: a quoted example must not satisfy a check with no review behind it.
//
// Inputs, all required, none defaulted:
//   --body-file <path>      the pull request body, verbatim
//   --head <sha>            the head commit as the merge will see it
//   --commits-file <path>   the PR's commits, one sha per line
//   --head-tree <sha>       optional: the head commit's tree, so a verdict may name it
//   --base <sha>            the branch being merged into, so a patch-id verdict can be checked.
//                           Without it a patch-id verdict is refused rather than assumed
//
// Usage: node scripts/pr-verdict-gate.mjs --body-file b.txt --head <sha> --commits-file c.txt [--head-tree <sha>] [--base <sha>]
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const value = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const bodyFile = value("--body-file") ?? process.env.PR_BODY_FILE;
const head = (value("--head") ?? process.env.PR_HEAD_SHA ?? "").trim().toLowerCase();
const base = (value("--base") ?? process.env.PR_BASE_SHA ?? "").trim().toLowerCase();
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

const VERDICT = /^\s*reviewed-by\s*:\s*(.+?)\s*,?\s*(head|tree|patch[- ]?id)\s+([0-9a-fA-F]{7,64})\s*$/i;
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
  if (match) {
    const spelled = match[2].toLowerCase();
    verdicts.push({ reviewer: match[1].trim(), field: /^patch/.test(spelled) ? "patch-id" : spelled, sha: match[3].toLowerCase() });
  }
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

const shaVerdicts = verdicts.filter((v) => v.field !== "patch-id");
const patchVerdicts = verdicts.filter((v) => v.field === "patch-id");

const byCommit = shaVerdicts.find((v) => namesHead(v.sha));
const byTree = shaVerdicts.find((v) => namesHeadTree(v.sha));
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

if (patchVerdicts.length > 0) {
  const computed = cutPatchId();
  const byPatchId = computed ? patchVerdicts.find((v) => v.sha === computed) : undefined;
  if (byPatchId) {
    console.log(
      `pr verdict: OK - ${byPatchId.reviewer} reviewed patch-id ${byPatchId.sha}, which is the patch-id this gate computes for the diff ${patchIdRange}` +
        ` (head ${head}${headTree ? `, tree ${headTree}` : ""}). A replay that changes only the base and the tree leaves that diff alone, so this verdict carries.`
    );
    process.exit(0);
  }
  if (!computed) {
    fail(
      "the patch-id in the body could not be recomputed",
      `${patchIdProblem}.\n` +
        patchVerdicts.map((v) => `Verdict: patch-id ${v.sha} (${v.reviewer})`).join("\n") +
        "\nA patch-id verdict is only worth the arithmetic the gate does itself, so one it cannot recompute is refused rather than waved through. Pass --base <sha> (the branch this pull request merges into) and run where both commits are present."
    );
  }
  fail(
    "the patch-id in the body is not this cut's patch-id",
    patchVerdicts.map((v) => `Verdict: patch-id ${v.sha} (${v.reviewer})`).join("\n") +
      `\nThe gate computes ${computed} for the diff ${patchIdRange} (head ${head}${headTree ? `, tree ${headTree}` : ""}).` +
      "\nA patch-id is compared whole and never by prefix, so a shortened one is refused. A different id means the diff from the merge base is not the diff that was reviewed - a replay that resolved differently, an edit since, or a base the cut does not contain - so the verdict is stale. Review the head and write a new line."
  );
}

const stale = shaVerdicts.filter((v) => inCommits(v.sha));
if (stale.length > 0) {
  fail(
    "the verdict names a commit that is not the head being merged",
    `Head: ${head}${headTree ? ` (tree ${headTree})` : ""}\n` +
      stale.map((v) => `Verdict: ${v.sha} (${v.reviewer})`).join("\n") +
      "\nThe tree moved after it was reviewed - a force-push or a new commit - so the verdict is stale. Review the head and write a new line."
  );
}

fail(
  "the verdict names neither the head, its tree, nor the cut's patch-id",
  verdicts.map((v) => `Verdict: ${v.field} ${v.sha} (${v.reviewer})`).join("\n") +
    `\nHead: ${head}${headTree ? ` (tree ${headTree})` : " (its tree was not given, so a verdict naming a tree could not match)"}` +
    `\nNone of those shas is the head, the head's tree, or one of the ${commits.length} commit(s) this pull request would merge.` +
    (base ? "" : "\nNo --base was given, so a verdict naming the cut's patch-id could not be checked either.")
);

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
// A refusal is the other half of a review:
//
//   Refused-by: <agent or name>, patch-id <40 hex>
//
// It names what it refuses with the same three fields a verdict uses - head, tree or patch-id - and
// it blocks that thing however many signatures sit beside it. One signature and one refusal on the
// same patch-id does not land. On 2026-12-17 four refusals reached the merge lane as messages and
// none reached a pull request body, so the gate never saw an objection and nothing but a person
// holding each cut kept them out; that is the shape the first case in
// tests/unit/pr-verdict-refusal.spec.ts pins.
//
// How many signatures a cut needs is the caller's to declare: `--require-signatures <n>`, default 1.
// A money cut needs the lanes it is supposed to have rather than any one verdict line, and nothing
// in this tree decides which cuts are money cuts - so the merge lane passes 2 for those instead of
// this script inventing a classification it cannot see.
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

// A review line names a reviewer and then one or more fields, in any order and separated by commas
// or by nothing but spaces: `head`, `tree`, `patch-id`, and the three that identify a range and are
// accepted and ignored - `base`, `merge-base`, `range`. A line is a signature when at least one of
// `head`, `tree`, `patch-id` is on it; a line carrying only range fields is refused by name below
// rather than counted, because a base is not something this gate can match a cut against.
//
// One field per line was the old grammar, and it made every lane write two lines to say what it
// meant - which is how one reviewer came to count as two signatures. See the dedupe below.
// A `range` names two commits, so its value is `A..B` (or `A...B`); every other field names one.
const VERDICT_FIELDS = /\b(head|tree|patch[- ]?id|base|merge[- ]?base|range)\s+([0-9a-fA-F]{7,64}(?:\.\.[.]?[0-9a-fA-F]{7,64})?)\b/gi;

/** One review line, or null when the line is not one. */
const parseReviewLine = (line) => {
  const head = /^\s*(reviewed-by|refused-by)\s*:\s*(.*)$/i.exec(line);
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
  VERDICT_FIELDS.lastIndex = 0;
  const first = VERDICT_FIELDS.exec(tail);
  if (!first) return { kind, bad: true, raw: line };
  const reviewer = tail.slice(0, first.index).replace(/[,\s]+$/, "").trim();
  if (!reviewer) return { kind, bad: true, raw: line };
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
    if (between !== "") return { kind, bad: true, raw: line };
    const spelled = match[1].toLowerCase();
    const field = /^patch/.test(spelled) ? "patch-id" : /^merge/.test(spelled) ? "merge-base" : spelled;
    fields.push({ field, sha: match[2].toLowerCase() });
    cursor = match.index + match[0].length;
    match = VERDICT_FIELDS.exec(tail);
  }
  if (tail.slice(cursor).replace(/[,\s]+/g, "") !== "") return { kind, bad: true, raw: line };
  return { kind, reviewer, fields, reason };
};

/** The fields that can identify what a reviewer read. A base is not one of them. */
const IDENTIFYING = new Set(["head", "tree", "patch-id"]);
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
const REFUSAL = /^\s*refused-by\s*:\s*(.+?)\s*,?\s*(head|tree|patch[- ]?id)\s+([0-9a-fA-F]{7,64})(?:\s*\((.*)\))?\s*$/i;
// Four columns is a quotation: an indented code block, a list continuation, a nested quote. Measured
// in columns the way markdown measures them - a space is one, a tab advances to the next multiple of
// four - because counting whitespace characters reads " \t" and "  \t" as two and three characters
// while the page renders both as code. One rule then covers all three shapes, where the fence rule
// only knew ``` and ~~~.
const indentColumns = (line) => {
  let columns = 0;
  for (const character of line) {
    if (character === " ") columns += 1;
    else if (character === "\t") columns += 4 - (columns % 4);
    else break;
  }
  return columns;
};
const verdicts = [];
const refusals = [];
const indented = [];
const unreadable = [];
const rangeOnly = [];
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
  // A refusal is a line about a review, so it counts here too: counting only "Reviewed-by" made a
  // body whose only review line was a refusal report zero mentions and print "nothing in the body
  // says who reviewed which head", which is the opposite of what the body said.
  if (/reviewed-by|refused-by/i.test(line)) mentions += 1;
  const parsed = parseReviewLine(line);
  if (!parsed) continue;
  if (indentColumns(line) >= 4) {
    indented.push(line.trim());
    continue;
  }
  if (parsed.bad) {
    unreadable.push(line.trim());
    continue;
  }
  if (!parsed.fields.some((field) => IDENTIFYING.has(field.field))) {
    // A line that names only a base, a merge-base or a range identifies a comparison, not the thing
    // that was read, so it is refused by name rather than silently counted as nothing.
    rangeOnly.push(parsed);
    continue;
  }
  if (parsed.kind === "refusal") refusals.push(parsed);
  else verdicts.push(parsed);
}

if (rangeOnly.length > 0) {
  fail(
    "a review line names only a base or a range",
    rangeOnly.map((v) => `Line: ${v.reviewer}: ${v.fields.map((f) => `${f.field} ${f.sha}`).join(", ")}`).join("\n") +
      "\nA line has to name the head, its tree, or the cut's patch-id - the things this gate can match against what is being merged. A base or a merge-base says what the diff was taken against, which is context and not the thing that was read."
  );
}

if (verdicts.length === 0) {
  if (inFence) {
    fail(
      "a code fence in the pull request body is never closed",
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

const fieldOf = (review, name) => review.fields.find((field) => field.field === name);
const namesPatchId = (sha) => Boolean(cutPatchId()) && sha === cutPatchId();

// A refusal blocks the thing it names whatever sits beside it, and it is checked before any
// signature. With several fields on a line, any of them matching is enough: a reviewer who refused
// a cut is refusing that content, whichever of its names they wrote down.
const refusedHead = refusals.find((r) => {
  const headField = fieldOf(r, "head");
  const treeField = fieldOf(r, "tree");
  return Boolean((headField && (namesHead(headField.sha) || namesHeadTree(headField.sha))) || (treeField && namesHeadTree(treeField.sha)));
});
if (refusedHead) {
  fail(
    "a reviewer refused this head",
    `Refused-by: ${refusedHead.reviewer}` +
      (refusedHead.reason ? ` - ${refusedHead.reason}` : "") +
      `\nHead: ${head}${headTree ? ` (tree ${headTree})` : ""}` +
      "\nA refusal on the head being merged blocks it whatever signatures the body also carries. Resolve the objection and have the reviewer sign the head that lands."
  );
}

const patchRefusals = refusals.filter((r) => fieldOf(r, "patch-id"));
const refusedPatch = patchRefusals.find((r) => namesPatchId(fieldOf(r, "patch-id").sha));
if (refusedPatch) {
  fail(
    "a reviewer refused this cut's patch-id",
    `Refused-by: ${refusedPatch.reviewer}, patch-id ${fieldOf(refusedPatch, "patch-id").sha}` +
      (refusedPatch.reason ? `\nThe reviewer's reason, in its own words: ${refusedPatch.reason}` : "") +
      `\nThe gate computes ${cutPatchId()} for the diff ${patchIdRange} (head ${head}${headTree ? `, tree ${headTree}` : ""}).` +
      "\nA refusal blocks the patch-id it names however many signatures sit beside it. A cut that is refused and signed is refused: re-cut it, have the reviewer sign the new id, and leave the refusal in the body as the record."
  );
}

// A patch-id a body names is never forgiven for being stale, even when a head or tree on the same
// line matches: the id is the content, and content that moved was not read. The reverse is the
// asymmetry this field exists for - a stale head or tree beside a matching patch-id is corroboration
// that lagged, which is what a rebase leaves behind.
const patchVerdicts = verdicts.filter((v) => fieldOf(v, "patch-id"));
const namedPatchIds = patchVerdicts.map((v) => fieldOf(v, "patch-id").sha);
if (patchVerdicts.length > 0 && !namedPatchIds.some((sha) => namesPatchId(sha))) {
  const computed = cutPatchId();
  if (!computed) {
    fail(
      "the patch-id in the body could not be recomputed",
      `${patchIdProblem}.\n` +
        patchVerdicts.map((v) => `Verdict: patch-id ${fieldOf(v, "patch-id").sha} (${v.reviewer})`).join("\n") +
        "\nA patch-id verdict is only worth the arithmetic the gate does itself, so one it cannot recompute is refused rather than waved through. Pass --base <sha> (the branch this pull request merges into) and run where both commits are present."
    );
  }
  fail(
    "the patch-id in the body is not this cut's patch-id",
    patchVerdicts.map((v) => `Verdict: patch-id ${fieldOf(v, "patch-id").sha} (${v.reviewer})`).join("\n") +
      `\nThe gate computes ${computed} for the diff ${patchIdRange} (head ${head}${headTree ? `, tree ${headTree}` : ""}).` +
      "\nA patch-id is compared whole and never by prefix, so a shortened one is refused. A different id means the diff from the merge base is not the diff that was reviewed - a replay that resolved differently, an edit since, or a base the cut does not contain - so the verdict is stale. Review the head and write a new line."
  );
}

// Every reviewer who signed, one entry per name. The dedupe is on the NAME, not on the line and not
// on the field: one reviewer writing `head <H>` on one line and `patch-id <P>` on the next wrote two
// lines about one review, and before this they counted as two signatures because the shas differ -
// which is the shape every lane actually writes, and the hole a per-line dedupe leaves open. Two
// distinct names is the most a body-only gate can mean, because the gate's header already says it
// cannot require the reviewer to be anyone in particular.
const matching = [];
for (const review of verdicts) {
  const patchField = fieldOf(review, "patch-id");
  const headField = fieldOf(review, "head");
  const treeField = fieldOf(review, "tree");
  const patchOk = Boolean(patchField && namesPatchId(patchField.sha));
  // A `head` field naming the head's tree, or a `tree` field naming the head, is the same claim: the
  // word on the line says which of the two the reviewer meant to quote, and both are corroboration
  // for the same commit.
  const shaOk = (field) => Boolean(field && (namesHead(field.sha) || namesHeadTree(field.sha)));
  const headOk = shaOk(headField);
  const treeOk = shaOk(treeField);
  if (!patchOk && !headOk && !treeOk) continue;
  if (matching.some((seen) => seen.reviewer.toLowerCase() === review.reviewer.toLowerCase())) continue;
  matching.push({
    reviewer: review.reviewer,
    field: patchOk ? "patch-id" : treeOk ? "tree" : "head",
    sha: patchOk ? patchField.sha : treeOk ? treeField.sha : headField.sha,
  });
}

const requiredSignatures = (() => {
  const raw = value("--require-signatures") ?? process.env.PR_REQUIRE_SIGNATURES ?? "1";
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
})();
if (matching.length >= requiredSignatures) {
  const first = matching[0];
  const how = first.field === "patch-id"
    ? `patch-id ${first.sha}, which is the patch-id this gate computes for the diff ${patchIdRange}`
    : first.field === "tree"
      ? `tree ${first.sha}, which is the tree of the head being merged`
      : `head commit ${first.sha}, which is the head being merged`;
  // The distinct names, not the matched lines. A gate that says "two signatures" and lists one name
  // twice is a gate reporting its own bug, and the doubled name is how the last hole was found.
  const names = matching.map((v) => v.reviewer);
  console.log(
    `pr verdict: OK - ${names.join(", ")} reviewed ${how}` +
      ` (head ${head}${headTree ? `, tree ${headTree}` : ""})` +
      (requiredSignatures > 1
        ? `, and this cut requires ${requiredSignatures} signatures: ${names.length} distinct reviewer(s) signed.`
        : ".")
  );
  process.exit(0);
}

if (matching.length > 0 && matching.length < requiredSignatures) {
  fail(
    "fewer signatures than this cut requires",
    `Matching: ${matching.map((v) => `${v.reviewer} (${v.field} ${v.sha})`).join(", ")}` +
      `\nThis cut was checked with --require-signatures ${requiredSignatures} and the body carries ${matching.length} distinct reviewer(s).` +
      "\nA money cut needs the lanes it is supposed to have rather than any one verdict line: the count is declared by the caller, because nothing in the tree decides which cuts are money cuts."
  );
}

const stale = verdicts
  .filter((v) => !fieldOf(v, "patch-id") || !namesPatchId(fieldOf(v, "patch-id").sha))
  .flatMap((v) =>
    v.fields
      // A field that names the head or its tree is the match, not a stale reference to it.
      .filter((field) => field.field !== "patch-id" && !namesHead(field.sha) && !namesHeadTree(field.sha) && inCommits(field.sha))
      .map((field) => ({ ...field, reviewer: v.reviewer }))
  );
if (stale.length > 0) {
  fail(
    "the verdict names a commit that is not the head being merged",
    `Head: ${head}${headTree ? ` (tree ${headTree})` : ""}\n` +
      stale.map((v) => `Verdict: ${v.field} ${v.sha} (${v.reviewer})`).join("\n") +
      "\nThe tree moved after it was reviewed - a force-push or a new commit - so the verdict is stale. Review the head and write a new line."
  );
}

fail(
  "the verdict names neither the head, its tree, nor the cut's patch-id",
  verdicts.map((v) => `Verdict: ${v.reviewer}: ${v.fields.map((f) => `${f.field} ${f.sha}`).join(", ")}`).join("\n") +
    `\nHead: ${head}${headTree ? ` (tree ${headTree})` : " (its tree was not given, so a verdict naming a tree could not match)"}` +
    `\nNone of those shas is the head, the head's tree, or one of the ${commits.length} commit(s) this pull request would merge.` +
    (base ? "" : "\nNo --base was given, so a verdict naming the cut's patch-id could not be checked either.")
);

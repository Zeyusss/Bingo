// What the sha tokens in a pull request body are allowed to be.
//
// A body is a record of what a lane ran, and the gates read it. Two stale shas got into a
// body on 25 Dec - `git diff --name-status 2e4ce511..610b38c` in the file-list header and
// `Provenance: head 610b38c0..., patch-id 3df2fac3...` - both left by edits applied to a copy
// of the body older than the last PATCH. Neither broke a gate: the file list under the header
// was right, and the provenance line was prose. Both sent a reader to a head that no longer
// existed, which is the failure a body is supposed to prevent.
//
// So the rule is the one that would have caught them, and nothing more:
//
//   - every sha token in a body is the head, the base, the tree, the patch-id, or sits in a
//     reviewer's verdict block (`Reviewed-by:` / `Refused-by:` and everything under it, up to the
//     next heading, the next verdict or the `comment <id>` line that closes it), which names the head
//     it signed - not always the head being merged - or on a `Superseded:` line, which names the thing
//     a refusal was about and is not this head by definition, and excuses that one line and nothing
//     under it: a note is not evidence about this head, so it carries no block with it;
//   - a verdict's own `head`, `tree` and `patch-id` are still checked, because they are the three
//     values a reader compares a signature against and excusing them would trade one hole for a
//     bigger one: each must be a whole 40-character sha, and the head must resolve as a commit in
//     the clone the check runs in. The tree is not resolved and the patch-id is not recomputed, on
//     purpose - the head resolving plus the range's own patch-id already pin the content, so
//     resolving the tree would only add a second way to fail on a clone that lacks the object, and
//     a patch-id is not an object in the repository at all but a value computed from a diff, so the
//     honest check of it is its shape. Recomputing it here would mean walking every verdict's range
//     and would make the checker slow enough to be skipped, which is how a guard stops being one;
//   - a sha inside a fenced block is excused only when that block is quoted evidence: the fence
//     contains the command line that produced it, and that command names `--pull N` for a pull that
//     is not this one. The exemption is keyed to a named other pull, never to the fence itself, so a
//     fence with no command line - or one naming this pull - is checked like any other prose. That is
//     what keeps the rule a claim about evidence rather than a hole: to use it, a person has to
//     write a command line naming another pull, in the diff, where a reviewer reads it. It arrived
//     on 27 Dec because the fix this checker needed could not be wired otherwise - a body showing a
//     checker's own output would have failed the checker, and the first person to hit that turns the
//     step off;
//   - every `git diff --name-status <base>..<head>` line in the body ends at the current head.
//
// Both halves are bounded by what actually went wrong. The first version exempted everything after
// the `### Signed` heading, and that heading sits near the end of every body this repo
// writes - so the exemption was the tail of the body, which is exactly where an edit lands when
// it appends instead of replacing. A stale provenance line appended below the heading passed
// the check that exists to refuse it. The second version cut a verdict's exemption at the first
// blank line, and that refused the shape both lanes wrote on 27 Dec: a signature followed by the
// paragraphs saying what was measured and what could not be seen. Asking reviewers to collapse
// their reasoning into one paragraph so a tool will pass makes the record worse to please an
// instrument, so the block runs to the next heading or the next verdict and the three fields on
// the verdict line are checked instead. The file-list rule reads every range rather than the
// first, so a stale header below a correct one is caught too. Both shapes are fixtures now.
//
// A comment id is a bare number and a sha carries a letter, so the token test is a letter
// rather than the length alone: without it every `comment 8074928676` would read as a stale sha.

const SHA_TOKEN = /\b[0-9a-f]{7,40}\b/g;
// A reviewer's verdict opens a block: the signature and the paragraphs under it are one piece of
// evidence, and the shas in that evidence are not claims about the head being merged.
/**
 * A review line, as the gate reads one: the label at under four columns of indentation, with
 * whitespace allowed before the colon. This is the ONE definition - `reviewLines` in
 * scripts/lib/review-comments.js, `verdictLines` below, and the gate's own parser all call it, so a
 * line cannot be a signature to one reader and invisible to another. It was three rules in three
 * places, and each of the last three refusals on this pull was a site that had not been converted.
 */
// A carriage return at the end of a line is not something the old pattern could cross: `.` does not
// match a line terminator in JavaScript, and `$` does not match before one, so a line that arrived with
// CRLF endings did not match at all - not counted, not compared, and not even refused as unparseable.
// Three comments across two pulls were written that way by a browser edit box, which writes a CR where
// the comment tool writes none, and each one's signature was invisible to every reader that calls this
// pattern (row 4533). The tail is captured with `[\s\S]` so a CR inside the line's own text cannot make
// the pattern fail, and `\s*$` eats the CR itself; the split in each reader stays the narrow one it was.
const REVIEW_LINE = /^\s*(reviewed-by|refused-by)\s*:\s*([\s\S]*?)\s*$/i;

/** Columns of indentation, a tab advancing to the next multiple of four. */
const indentColumns = (line) => {
  let columns = 0;
  for (const character of line) {
    if (character === " ") columns += 1;
    else if (character === "\t") columns += 4 - (columns % 4);
    else break;
  }
  return columns;
};

/** Whether a line is a review line: the label, under four columns of indentation. */
const isReviewLine = (line) => REVIEW_LINE.test(line) && indentColumns(line) < 4;

/** A clearing line, held to the same indentation rule as a verdict. */
const isSupersededLine = (line) => /^\s*superseded\s*:/i.test(line) && indentColumns(line) < 4;

const VERDICT_LINE = REVIEW_LINE;
// `Superseded:` is the line that answers a refusal about a head or a diff this pull no longer
// carries, so it necessarily names a sha that is not the head being merged - that is the whole point
// of it. Without this, the one body shape the verdict gate asks for is the one shape this check
// refuses, and the two gates contradict each other. It excuses its own line and nothing else: a note
// whose whole use is to name a value that is stale by definition is not evidence about this head, so
// it gets no block. It still ends one, so a Superseded line under a signature cannot keep that
// signature's excuse running past it.
const SUPERSEDED_LINE = /^Superseded:/i;
// Every line that is a verdict of some kind: the two that open a block, and the note that names what
// a refusal was about. What a verdict's own `head`, `tree` and `patch-id` are checked for does not
// depend on which kind it is, so reading those fields uses this rather than the block rule.
const ANY_VERDICT_LINE = /^(Reviewed-by|Refused-by|Superseded):/i;

/** A sha in a body: hex, at least 7 characters, and at least one letter. A comment id is digits only. */
const looksLikeSha = (token) => /[a-f]/.test(token);

/**
 * A line that closes a verdict: the `comment <id>` line this repo's bodies put under each signature.
 *
 * It is the block's other terminator, and the reason a body whose Signed section is the last thing in
 * it is still checked: without it, everything under the last verdict would be excused to the end of
 * the body, which is the tail the first version exempted by accident and the shape the fixture at
 * the bottom of `body-shas-check.spec.ts` appends a stale provenance line into.
 */
const VERDICT_CLOSE = /^comment\s+\d+\s*$/;

/**
 * The line indexes a reviewer's verdict block occupies: a `Reviewed-by:` or `Refused-by:` line, plus
 * every line under it, up to the next heading, the next verdict, or the `comment <id>` line that
 * closes it.
 *
 * A `Superseded:` line is excused on its own and ends any block it lands in. It names a value that is
 * stale by definition, so the line is the whole exemption; giving it a block made it the one place a
 * stale sha could be parked with prose around it, which is the shape this file exists to refuse.
 *
 * The block does not end at a blank line. It did until 27 Dec, and that refused the shape both
 * lanes write: a signature, then the paragraphs recording what was measured and what could not be
 * seen. The reasons are the part worth keeping, so they are excused with the line that introduced
 * them, and what stops the excuse from swallowing the body is the heading and the closing comment
 * line - every section after `### Signed` in this repo's bodies opens with one, and every signature
 * is followed by one.
 */
const verdictLines = (body) => {
  const lines = String(body ?? "").split("\n");
  const out = new Set();
  let inVerdict = false;
  lines.forEach((line, index) => {
    if (isSupersededLine(line)) {
      out.add(index);
      inVerdict = false;
      return;
    }
    if (isReviewLine(line)) {
      out.add(index);
      inVerdict = true;
      return;
    }
    if (inVerdict && !/^#{1,6}\s/.test(line)) {
      out.add(index);
      if (VERDICT_CLOSE.test(line)) inVerdict = false;
      return;
    }
    inVerdict = false;
  });
  return out;
};

/**
 * The `head`, `tree` and `patch-id` a verdict line names, in the order they appear on it.
 *
 * Only the verdict line itself is read, never its block: a reviewer's later paragraph can name a
 * superseded head or the head it signed, and neither is this line's own claim about what it read.
 */
const VERDICT_FIELD = /(?:^|[\s,(])(head|tree|patch-id)\s+`?([0-9a-f]{7,40})`?/gi;

const verdictFields = (body) => {
  const lines = String(body ?? "").split("\n");
  const out = [];
  lines.forEach((line, index) => {
    if (!isReviewLine(line) && !isSupersededLine(line)) return;
    const fields = { line: index + 1, text: line };
    VERDICT_FIELD.lastIndex = 0;
    let match;
    while ((match = VERDICT_FIELD.exec(line)) !== null) {
      const key = match[1].toLowerCase() === "patch-id" ? "patchId" : match[1].toLowerCase();
      if (!fields[key]) fields[key] = match[2];
    }
    if (fields.head || fields.tree || fields.patchId) out.push(fields);
  });
  return out;
};

/** A fence delimiter: three backticks, whatever follows them. */
const FENCE = /^\s*```/;
/** The flag that makes a fence quoted evidence: a command line naming the pull it ran against. */
const PULL_FLAG = /--pull\s+(\d+)/;

/**
 * The line indexes a fenced block occupies, when that block is quoted evidence about another pull.
 *
 * Both conditions are required and both are about the block's own content: it has to carry the
 * command that produced it, and that command has to name a `--pull` other than this body's pull. A
 * fence with no command line, an unclosed fence, or a command naming this pull gets nothing - the
 * shas in it are this body's claim and are checked. Keying the exemption to a named other pull is
 * what stops it from being an exemption for fences.
 */
const quotedFences = (body, pull) => {
  // A checker that does not know which pull it is checking cannot call any fence "about another
  // pull". Without a pull, `String(named) !== String(pull)` is true for every fence that names one -
  // including a fence naming the very pull being checked - so the whole exemption fired and the
  // checker went green over a body it had not read. No pull means no fence is quoted evidence: the
  // shas inside are this body's claim and get checked. The shipped CLI cannot reach this (a missing
  // `--pull` is exit 2), but the workflow wiring this checker is being built for is the first caller
  // that is not the CLI, and a caller that forgets the pull must not get a silent green.
  if (pull === undefined || pull === null || String(pull).trim() === "") return new Set();
  const lines = String(body ?? "").split("\n");
  const out = new Set();
  let start = -1;
  let pulls = [];
  const close = (endExclusive) => {
    const other = pulls.find((named) => String(named) !== String(pull));
    if (other !== undefined) {
      for (let index = start; index < endExclusive; index += 1) out.add(index);
    }
  };
  lines.forEach((line, index) => {
    if (FENCE.test(line)) {
      if (start === -1) {
        // No reset here: `pulls` is only non-empty while a fence is open, and opening a second fence
        // means the first has closed - which resets it below. The reset used to sit here as well,
        // and it was unreachable: removing either line left the other covering for it, so no
        // mutation could red and no case could pin it. One reset, in the close path, and a case that
        // reds when it goes.
        start = index;
      } else {
        close(index + 1);
        start = -1;
        pulls = [];
      }
      return;
    }
    if (start !== -1) {
      const match = line.match(PULL_FLAG);
      if (match) pulls.push(match[1]);
    }
  });
  return out;
};

/** Every sha token in the body, with the line it sits on and whether a verdict line excuses it. */
const shaTokens = (body, pull) => {
  const lines = String(body ?? "").split("\n");
  const verdict = verdictLines(body);
  const quoted = quotedFences(body, pull);
  const out = [];
  lines.forEach((line, index) => {
    for (const match of line.matchAll(SHA_TOKEN)) {
      const token = match[0];
      if (!looksLikeSha(token)) continue;
      out.push({
        token,
        line: index + 1,
        text: line,
        verdict: verdict.has(index),
        quoted: quoted.has(index),
      });
    }
  });
  return out;
};

/** Every `git diff --name-status <base>..<head>` line in the body, in the order they appear. */
const fileListRanges = (body) => {
  const lines = String(body ?? "").split("\n");
  const out = [];
  lines.forEach((line, index) => {
    const match = line.match(/git diff --name-status\s+([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})/);
    if (match) out.push({ base: match[1], head: match[2], line: index + 1, text: line });
  });
  return out;
};

const sameSha = (named, actual) =>
  Boolean(named && actual) &&
  (actual === named || String(actual).startsWith(named) || String(named).startsWith(actual));

/**
 * The three values a signature is read against, checked instead of excused.
 *
 * A verdict's own `head`, `tree` and `patch-id` used to be skipped with the rest of its line,
 * because a reviewer may sign a head that is not the one being merged. Skipping them is the hole:
 * a typo or a prefix in a signature's own sha then passes silently, and the block excusal above
 * would have made that hole wider. So they are read here, and what each one is checked for follows
 * from what it is - `head` is a commit and must exist in the clone, `tree` and `patch-id` are
 * checked for shape only. Resolving the tree would add a second way to fail on a clone that lacks
 * the object without telling a reader anything the head and the range's own patch-id do not already
 * pin, and a patch-id is not an object in the repository at all - it is computed from a diff - so
 * its honest check is that it is a whole sha and not a fragment.
 *
 * `resolves` is supplied by the caller because only the caller has git; the case drives this
 * function with its own predicate.
 */
const verdictFieldProblems = (body, resolves, options = {}) => {
  // `resolveHeads` is false for a line a reviewer has already superseded: the newest line per
  // reviewer is the one compared against this clone, and a line that named a head the clone cannot
  // hold is exactly what a re-parented cut leaves behind. The shape check below still runs on every
  // line - a fragment in a superseded line is still a fragment - and the sha rules in the caller are
  // untouched, so the superseded line's values still have to mean something.
  const resolveHeads = options.resolveHeads !== false;
  const problems = [];
  for (const field of verdictFields(body)) {
    for (const [key, label] of [["head", "head"], ["tree", "tree"], ["patchId", "patch-id"]]) {
      const value = field[key];
      if (!value) continue;
      if (!/^[0-9a-f]{40}$/.test(value)) {
        problems.push({
          kind: "VERDICT_FIELD_NOT_A_SHA",
          line: field.line,
          message: `line ${field.line} is a verdict whose ${label} is \`${value}\`: a signature names what it signed by a whole sha, and a prefix or a typo there is a value nobody can check`,
        });
        continue;
      }
      if (key === "head" && resolveHeads && typeof resolves === "function" && !resolves(value, "commit")) {
        problems.push({
          kind: "VERDICT_HEAD_UNRESOLVED",
          line: field.line,
          message: `line ${field.line} is a verdict naming head \`${value}\`, which is not a commit in this clone - fetch it or re-sign`,
        });
      }
    }
  }
  return problems;
};

/**
 * The two rules, as a list of problems. Empty means every sha in the body means something.
 *
 * `known` is the set a body may name: the head, the base, the tree and the patch-id.
 */
const checkBodyShas = (body, known, options = {}) => {
  const problems = [];
  // The values a reviewer signed, from every source the caller read - the body's own verdict blocks
  // and the accepted comments. A body that names the head a reviewer signed is accounting for it, and
  // until this existed the only accounting the check could see was a block in the body itself, which
  // is why a pull signed in comments red a check whose reason had already been answered.
  const signed = Array.isArray(options.signedValues) ? options.signedValues.filter(Boolean) : [];
  const allowed = [known.head, known.base, known.tree, known.patchId, ...signed].filter(Boolean);

  // Loud, and named: the shas inside a fence are checked either way now, and a reader who sees one
  // red needs to know the check was never told which pull it was checking rather than that the body
  // quoted a stale run.
  const pullMissing = options.pull === undefined || options.pull === null || String(options.pull).trim() === "";
  if (pullMissing) {
    const fence = String(body ?? "").split("\n").findIndex((line) => PULL_FLAG.test(line));
    if (fence !== -1) {
      problems.push({
        kind: "PULL_REQUIRED",
        line: fence + 1,
        message: `line ${fence + 1} quotes a run against a pull, and this check was given no pull to compare it with - with no pull no fence is quoted evidence, so the shas inside are read as this body's claim`,
      });
    }
  }

  for (const token of shaTokens(body, options.pull)) {
    if (token.verdict) continue;
    if (token.quoted) continue;
    if (allowed.some((value) => sameSha(token.token, value))) continue;
    problems.push({
      kind: "STALE_SHA",
      line: token.line,
      // The coordinates are printed, and the line is quoted as the line. The old sentence put the
      // body's own words straight after "which is not the head, the base, the tree or the patch-id",
      // so a provenance line reading back a base, a tree and a head looked like the check's own
      // coordinates and read as a check contradicting itself: on #3308 the same line was refused
      // three times while the message appeared to name the values it had just rejected.
      message:
        `line ${token.line} names \`${token.token}\`, which is not this pull's head, base, tree or patch-id. ` +
        `Checked against head ${known.head}, base ${known.base ?? "(none given)"}, tree ${known.tree ?? "(none given)"}, patch-id ${known.patchId ?? "(none computed)"}. ` +
        `The line says: ${token.text.trim().slice(0, 120)}`,
    });
  }

  const ranges = fileListRanges(body);
  for (const range of ranges) {
    if (sameSha(range.head, known.head)) continue;
    problems.push({
      kind: "STALE_FILE_LIST_HEAD",
      line: range.line,
      message: `line ${range.line} ends the file-list range at \`${range.head}\`, not at the head \`${String(known.head).slice(0, 7)}\``,
    });
  }

  problems.push(...verdictFieldProblems(body, options.resolves, { resolveHeads: options.resolveHeads !== false }));

  return { problems, ok: problems.length === 0, tokens: shaTokens(body, options.pull), ranges };
};

module.exports = {
  shaTokens,
  fileListRanges,
  checkBodyShas,
  verdictLines,
  verdictFields,
  verdictFieldProblems,
  quotedFences,
  looksLikeSha,
  REVIEW_LINE,
  indentColumns,
  isReviewLine,
  isSupersededLine,
};

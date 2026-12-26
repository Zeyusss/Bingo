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
//   - every sha token in a body is the head, the base, the tree, the patch-id, or sits on a
//     reviewer's verdict line (`Reviewed-by:` / `Refused-by:` and its continuations), which
//     names the head it signed - not always the head being merged - or on a `Superseded:` line,
//     which names the thing a refusal was about and is not this head by definition;
//   - every `git diff --name-status <base>..<head>` line in the body ends at the current head.
//
// Both halves are bounded by what actually went wrong. The first version exempted everything
// after the `### Signed` heading, and that heading sits near the end of every body this repo
// writes - so the exemption was the tail of the body, which is exactly where an edit lands when
// it appends instead of replacing. A stale provenance line appended below the heading passed
// the check that exists to refuse it. And the first version read only the first file-list line,
// so a stale header below a correct one was invisible. Both shapes are fixtures now.
//
// A comment id is a bare number and a sha carries a letter, so the token test is a letter
// rather than the length alone: without it every `comment 8074928676` would read as a stale sha.

const SHA_TOKEN = /\b[0-9a-f]{7,40}\b/g;
// `Superseded:` is the line that answers a refusal about a head or a diff this pull no longer
// carries, so it necessarily names a sha that is not the head being merged - that is the whole point
// of it. Without this, the one body shape the verdict gate now asks for is the one shape this check
// refuses, and the two gates contradict each other.
const VERDICT_LINE = /^(Reviewed-by|Refused-by|Superseded):/i;

/** A sha in a body: hex, at least 7 characters, and at least one letter. A comment id is digits only. */
const looksLikeSha = (token) => /[a-f]/.test(token);

/**
 * The line indexes a reviewer's verdict occupies: a `Reviewed-by:` or `Refused-by:` line, plus
 * the lines that continue it, up to the next blank line, the next verdict or a heading.
 */
const verdictLines = (body) => {
  const lines = String(body ?? "").split("\n");
  const out = new Set();
  let inVerdict = false;
  lines.forEach((line, index) => {
    if (VERDICT_LINE.test(line)) {
      out.add(index);
      inVerdict = true;
      return;
    }
    if (inVerdict && line.trim() !== "" && !/^#{1,6}\s/.test(line)) {
      out.add(index);
      return;
    }
    inVerdict = false;
  });
  return out;
};

/** Every sha token in the body, with the line it sits on and whether a verdict line excuses it. */
const shaTokens = (body) => {
  const lines = String(body ?? "").split("\n");
  const verdict = verdictLines(body);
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
 * The two rules, as a list of problems. Empty means every sha in the body means something.
 *
 * `known` is the set a body may name: the head, the base, the tree and the patch-id.
 */
const checkBodyShas = (body, known) => {
  const problems = [];
  const allowed = [known.head, known.base, known.tree, known.patchId].filter(Boolean);

  for (const token of shaTokens(body)) {
    if (token.verdict) continue;
    if (allowed.some((value) => sameSha(token.token, value))) continue;
    problems.push({
      kind: "STALE_SHA",
      line: token.line,
      message: `line ${token.line} names \`${token.token}\`, which is not the head, the base, the tree or the patch-id: ${token.text.trim().slice(0, 120)}`,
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

  return { problems, ok: problems.length === 0, tokens: shaTokens(body), ranges };
};

module.exports = { shaTokens, fileListRanges, checkBodyShas, verdictLines, looksLikeSha };

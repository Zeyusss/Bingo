// The two parsers and the comparison behind scripts/check-body-file-list.mjs.
//
// They live here rather than inside the CLI so a case can drive them without a
// token, a network or a clone: the first version shipped with no case, and the
// rename hole below is exactly what a case would have caught.
//
// Why this exists at all: a pull request body states the files its head changes,
// and nothing compared that statement with the commit. #2567 carried a third file
// its body never named, and landing it would have deleted a case that had merged
// forty minutes earlier - invisible in `git diff <base> <head>`, because one
// commit added the spec and the next deleted it.

/**
 * Paths named by a `git diff --name-status` listing, keyed to the letter that
 * changed them.
 *
 * Rename and copy lines carry three fields - `R100<TAB>old<TAB>new` - and both
 * paths belong to the commit: the old one because it stops existing, the new one
 * because it starts. A matcher that only knew `^([AMDRT])\s+(\S+)$` returned no
 * match for that line at all, so a renamed file entered neither side of the
 * comparison - a body could omit it and pass, and a body that named both paths
 * was refused for naming files the head "did not change". Both are the same hole.
 */
const parseNameStatus = (text) => {
  const paths = new Map();
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) continue;
    // `git diff --name-status` separates fields with a tab; a body written by hand separates
    // them with spaces. Both are the same listing, so both are read - a parser that only knew
    // the tab form named nothing in every body this lane had already written, which is a green
    // that proves nothing rather than a red that says so.
    const tabbed = line.split("\t").map((field) => field.trim()).filter((field) => field !== "");
    const fields =
      tabbed.length >= 2
        ? tabbed
        : (() => {
            const spaced = line.match(/^\s*([A-Z]\d*)\s{1,}(.+?)\s*$/);
            return spaced ? [spaced[1], spaced[2]] : [];
          })();
    if (fields.length < 2) continue;
    const status = fields[0];
    const letter = status[0];
    if (!/^[AMDRTCUX]/.test(status)) continue;
    if (fields.length === 2) {
      // `M\tpath`, `A\tpath`, `D\tpath`, `T\tpath`.
      paths.set(fields[1], letter);
      continue;
    }
    // `R100\told\tnew` and `C100\told\tnew`: a rename or copy names two paths.
    const [from, to] = fields.slice(-2);
    paths.set(from, letter);
    paths.set(to, letter);
  }
  return paths;
};

/**
 * The files a body claims, from the fenced block it introduced with
 * `git diff --name-status`.
 *
 * Only that block is read. A body also quotes output - a refusal it printed, an
 * earlier head's listing kept as a record of what a re-cut took out - and reading
 * those as claims refuses a body for naming a file it was only quoting.
 *
 * When a body carries more than one such block (a re-cut that keeps the old
 * listing), the block whose command names the head is the one that speaks for the
 * head; with no head in any command, the last block wins, because a body is
 * written forward and the newest listing is the one at the bottom.
 */
const parseBodyFileList = (body, headSha) => {
  const lines = String(body ?? "").split("\n");
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*```/.test(lines[i])) continue;
    const before = lines.slice(Math.max(0, i - 2), i).join("\n");
    const firstInside = (lines.slice(i + 1).find((line) => line.trim() !== "") ?? "").trim();
    const introduced =
      /git diff --name-status/.test(before) || firstInside.startsWith("git diff --name-status");
    if (!introduced) continue;
    let end = i + 1;
    while (end < lines.length && !/^\s*```/.test(lines[end])) end += 1;
    const content = lines.slice(i + 1, end).join("\n");
    blocks.push({ content, command: [before, firstInside].join("\n") });
    i = end;
  }
  if (blocks.length === 0) return { paths: new Map(), block: null, blocks: 0 };
  const head = String(headSha ?? "").slice(0, 7);
  const matching = head
    ? blocks.filter((block) => block.command.includes(head))
    : [];
  const chosen = matching.length > 0 ? matching[matching.length - 1] : blocks[blocks.length - 1];
  return { paths: parseNameStatus(chosen.content), block: chosen, blocks: blocks.length };
};

/**
 * The two directions a body can be wrong in, kept apart because they mean
 * different things to the person reading the report.
 */
const compareFileLists = (actual, named) => {
  const missingFromBody = [...actual.keys()].filter((path) => !named.has(path));
  const notInHead = [...named.keys()].filter((path) => !actual.has(path));
  return {
    missingFromBody,
    notInHead,
    agrees: missingFromBody.length === 0 && notInHead.length === 0,
  };
};

/**
 * Whether the body opens with the row line the house bar requires.
 *
 * Every cut arrives with one, and nothing read it: #2564's body opened straight into a title, went
 * to the reviewer and landed that way, because a convention that lives in a body is only as good as
 * the reader who remembers it. This is the reader.
 *
 * It is deliberately a separate answer from the file list, so the refusal says "no row line" rather
 * than arriving as a file-list mismatch: the two are different defects and a person fixes them
 * differently.
 */
const rowLineProblem = (body) => {
  const first = String(body ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (!first) return "the body is empty, so it has no row line";
  if (!/^Row\b/i.test(first)) {
    return "the body has no row line: its first line is not a `Row ...` line naming the register row or the todo this cut serves";
  }
  return null;
};

module.exports = { parseNameStatus, parseBodyFileList, compareFileLists, rowLineProblem };

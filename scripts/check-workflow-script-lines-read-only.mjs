#!/usr/bin/env node
// The rule that a cut is checked by re-running the step's own command assumes the re-run is a read.
//
// That is a property of the workflows, not of the rule. At the sha this was written every `node
// scripts/` line in every workflow runs a script with no `--write`, `--fix` or `--update`, so running
// one again changes nothing. The first line that writes - a formatter, a codemod, a snapshot update -
// turns the instruction into "change the tree you are judging, then read the exit code", and the
// person following the rule would not know they had changed the diff: the thing checked and the thing
// judged become the same file.
//
// So this reads the workflows through a YAML parser and asks what each `run` value actually is, rather
// than re-deriving YAML's block rules by hand. A hand-written fold got `run: >` wrong three ways -
// a trailing comment on the indicator, a paragraph break, and a more-indented line - and a guard that
// is quiet on the ordinary way a command is written is not a guard. `js-yaml` is already a
// devDependency and is the format's own answer for `>`, `|`, comments, indentation and paragraphs.
//
// The parse gives the command, not the line, so a finding is located by searching the raw text for the
// command's first token, from the end of the previous finding onwards. Two commands that begin with the
// same token are therefore reported on successive lines rather than both on the first; a token that
// appears nowhere in the raw text is reported without a line rather than with a wrong one.
//
//   node scripts/check-workflow-script-lines-read-only.mjs [--dir <dir>] [--json]
//
// The dir defaults to .github/workflows. A tree with no workflow file, a workflow that does not parse,
// or no script line anywhere, is exit 2 rather than a pass: a check that compared nothing must not read
// as a pass.

import fs from "fs";
import path from "path";
import yaml from "js-yaml";

const WRITING = ["--write", "--fix", "--update"];

const parseArgs = (argv) => {
  const out = { dir: ".github/workflows", json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--dir") out.dir = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
};

// A shell line that runs a script, in either spelling the workflows use.
const runsScript = (line) => /\bnode\s+(?:\.\/)?scripts\/[\w./-]+/.test(line);

// The flag, as a token: `--write` counts, `--writeable` does not, and a flag inside a quoted string on
// a script line counts too - a script that reads its own arguments is exactly what would write.
const writingFlag = (line) => {
  for (const flag of WRITING) {
    const at = line.search(new RegExp(`(^|\\s)${flag}(=|\\s|$)`));
    if (at !== -1) return flag;
  }
  return null;
};

// Every `run` value in the document, in the order a reader meets them.
const runValues = (node, out = []) => {
  if (Array.isArray(node)) {
    for (const item of node) runValues(item, out);
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "run" && typeof value === "string") out.push(value);
      else runValues(value, out);
    }
  }
  return out;
};

// The lines the shell runs from one `run` value: a backslash continuation is one line to the shell.
const shellLines = (value) => value.replace(/\\\n[ \t]*/g, " ").split("\n");

// The script's own path, not the first token: every command here starts with `node`, so locating on
// that would put the first finding on the first `node` line in the file. The path is what the command
// is about, and the search runs from the end of the previous finding so a script used twice is
// reported twice, on successive lines.
const locate = (raw, cursor, token) => {
  for (let at = cursor; at < raw.length; at += 1) {
    if (raw[at].includes(token)) return at;
  }
  for (let at = 0; at < raw.length; at += 1) {
    if (raw[at].includes(token)) return at;
  }
  return -1;
};

const find = (dir) => {
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml")).sort();
  } catch {
    return { files: 0, lines: 0, found: [], unparsed: [] };
  }
  let lines = 0;
  const found = [];
  const unparsed = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const text = fs.readFileSync(file, "utf8");
    let doc;
    try {
      doc = yaml.load(text);
    } catch (error) {
      unparsed.push({ file, message: String(error && error.message ? error.message.split("\n")[0] : error) });
      continue;
    }
    const raw = text.split("\n");
    let cursor = 0;
    for (const value of runValues(doc)) {
      for (const line of shellLines(value)) {
        if (!runsScript(line)) continue;
        lines += 1;
        const flag = writingFlag(line);
        if (!flag) continue;
        const token = (line.match(/scripts\/[\w./-]+/) || [line.trim().split(/\s+/)[0]])[0];
        const at = locate(raw, cursor, token);
        if (at !== -1) cursor = at + 1;
        found.push({ file, line: at === -1 ? null : at + 1, flag, text: line.trim().replace(/\s+/g, " ") });
      }
    }
  }
  return { files: names.length, lines, found, unparsed };
};

const main = () => {
  const { dir, json } = parseArgs(process.argv.slice(2));
  const { files, lines, found, unparsed } = find(dir);
  if (json) {
    console.log(JSON.stringify({ dir, files, lines, found, unparsed }, null, 2));
  } else if (unparsed.length) {
    console.error(`${unparsed.length} workflow(s) do not parse, so this read nothing from them:`);
    for (const item of unparsed) console.error(`  ! ${item.file}: ${item.message}`);
    console.error("CANNOT RUN: a workflow this cannot parse is a workflow it cannot judge.");
  } else if (found.length) {
    console.error(
      `${found.length} workflow script line(s) carry a flag that writes to the tree, so re-running the step is not a read:`,
    );
    for (const hit of found) console.error(`  ! ${hit.file}:${hit.line ?? "?"}: ${hit.flag}: ${hit.text}`);
    console.error("A step that writes changes the diff it is judging. Run it as a local step, or give the CI step a read-only flag.");
  } else if (lines === 0) {
    console.error(
      `CANNOT RUN: no script line in any workflow under ${dir}. A check that read nothing is not a pass - check the dir, or the workflows moved.`,
    );
    return 2;
  } else {
    console.log(
      `workflow script lines: ${lines} line(s) across ${files} workflow(s), none carries ${WRITING.join(", ")}`,
    );
  }
  if (unparsed.length) return 2;
  return found.length ? 1 : 0;
};

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = main();

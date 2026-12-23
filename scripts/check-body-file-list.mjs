#!/usr/bin/env node
// Does the pull request body name the files the head actually changes?
//
// #2567's single commit carried a third file its body never named - a spec the dev's tree had
// captured from before another cut landed - and landing it would have deleted a case that had
// merged forty minutes earlier. Nothing in the checks looked: `identity` caught the *number* in
// the range, and the body's file list was never compared to the commit's. The range's own diff
// could not show it either, because one commit added the spec and the next deleted it.
//
//   GITHUB_TOKEN=... node scripts/check-body-file-list.mjs --pull 2567 [--head <sha>]
//
// `--head` checks a commit other than the pull's current head, which is how a re-cut is checked
// before it is pushed: the body says what it should change, the sha says what it does.
//
// Exit 0 when the body and the head agree, 1 when they disagree, 2 when the check could not run.
// A check that could not run is never a pass - and "could not run" covers every way this can fail
// to read git: a fetch that cannot reach the remote, a base branch the remote does not serve, a
// head that is not in the local clone. The first version let those throw, which exited 1 and read
// as a disagreement about the body.
//
// The parsing and the comparison live in scripts/lib/body-file-list.js so a case can drive them
// without a token, a network or a clone; tests/unit/body-file-list-check.spec.ts is that case, and
// the rename hole it now covers is what shipping without one cost.

import { execFileSync } from "child_process";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { parseBodyFileList, parseNameStatus, compareFileLists, rowLineProblem } = require("./lib/body-file-list.js");
const { subjectNamesPull } = require("./lib/commit-subject-shape.js");

const args = process.argv.slice(2);
const value = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};
const repo = value("--repo") ?? "Zeyusss/Bingo";
const pull = value("--pull");
const headOverride = value("--head");
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";

const say = (line) => console.error(line);
const stop = (code, line) => {
  say(line);
  process.exit(code);
};

// Every git call goes through here: a throw is exit 2, never an uncaught 1.
const git = (gitArgs) => {
  try {
    return execFileSync("git", gitArgs, { encoding: "utf8" });
  } catch (error) {
    stop(2, `check-body-file-list: git ${gitArgs.join(" ")} failed (${error?.status ?? "no status"}): ${String(error?.stderr ?? error?.message ?? error).trim().split("\n")[0]}`);
  }
};

if (!pull) stop(2, "check-body-file-list: --pull <number> is required.");
if (!token) stop(2, "check-body-file-list: no GITHUB_TOKEN/GH_TOKEN in the environment, so the body cannot be read.");

const api = async (path) => {
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      headers: { Authorization: `token ${token}`, Accept: "application/vnd.github+json" },
    });
  } catch (error) {
    stop(2, `check-body-file-list: ${path} could not be reached (${error?.message ?? error}).`);
  }
  if (!res.ok) stop(2, `check-body-file-list: ${path} answered ${res.status}.`);
  return res.json();
};

const pullRequest = await api(`/pulls/${pull}`);
const head = headOverride ?? pullRequest.head.sha;
const rowProblem = rowLineProblem(pullRequest.body);
if (rowProblem) {
  stop(1, `check-body-file-list: pull #${pull} - ${rowProblem}.`);
}

const parsed = parseBodyFileList(pullRequest.body, head);
if (parsed.block === null) {
  stop(2, `check-body-file-list: pull #${pull}'s body carries no \`git diff --name-status\` block, so there is nothing to compare. Add one, or run this by hand.`);
}

git(["fetch", "-q", "origin", pullRequest.base.ref]);
let mergeBase;
try {
  mergeBase = execFileSync("git", ["merge-base", head, `origin/${pullRequest.base.ref}`], { encoding: "utf8" }).trim();
} catch (error) {
  stop(2, `check-body-file-list: no merge base between ${head.slice(0, 8)} and origin/${pullRequest.base.ref} - is the head in this clone? (${String(error?.stderr ?? error).trim().split("\n")[0]})`);
}

// Each commit's own file list, unioned - not `git diff <base> <head>`. A file that appears in any
// commit in the range is a file the body has to name, whatever the net effect is, because that is
// the commit that would land.
const commits = git(["rev-list", "--reverse", `${mergeBase}..${head}`]).split("\n").filter(Boolean);
const actual = new Map();
const byCommit = new Map();
for (const commit of commits) {
  const listed = parseNameStatus(git(["show", "--name-status", "--format=", commit]));
  for (const [path, letter] of listed) {
    actual.set(path, letter);
    if (!byCommit.has(path)) byCommit.set(path, []);
    byCommit.get(path).push(`${commit.slice(0, 8)} ${letter}`);
  }
}

// The pull number in every subject, checked here because this is the first place it exists.
//
// A lane cannot put the number in a commit before the pull that owns it exists, so the pre-push hook
// cannot demand it - it used to, and a hook that refuses every first push is a hook people learn to
// bypass. This is the other end of the same rule: the number is refused where it is knowable, on the
// pull it names, and the `identity` job refuses it on the range after the push. The subject's number
// is how a landed commit maps to its pull, so it is checked one step later rather than dropped.
const subjectProblems = [];
for (const commit of commits) {
  const subject = git(["log", "-1", "--format=%s", commit]).trim();
  const problem = subjectNamesPull(subject, pull);
  if (problem) subjectProblems.push(`${commit.slice(0, 8)} ${problem}`);
}

const named = parsed.paths;
const result = compareFileLists(actual, named);
say(`check-body-file-list: pull #${pull}, merge base ${mergeBase.slice(0, 8)}, head ${head.slice(0, 8)} - ${commits.length} commit(s), ${actual.size} file(s) touched across them, ${named.size} named in the body${parsed.blocks > 1 ? ` (${parsed.blocks} listings, the one naming this head was read)` : ""}.`);
if (result.missingFromBody.length > 0) {
  say("  IN_THE_COMMIT_NOT_IN_THE_BODY - each of these would land without the body saying so:");
  for (const path of result.missingFromBody) say(`    ${actual.get(path)}  ${path}   (${(byCommit.get(path) ?? []).join(", ")})`);
}
if (result.notInHead.length > 0) {
  say("  IN_THE_BODY_NOT_IN_THE_COMMIT - the body claims files this head does not change:");
  for (const path of result.notInHead) say(`    ${path}`);
}
if (subjectProblems.length > 0) {
  say("  SUBJECT_NAMES_NO_PULL - each of these commits would land without a reader being able to trace it to this pull:");
  for (const problem of subjectProblems) say(`    ${problem}`);
}
if (!result.agrees || subjectProblems.length > 0) {
  say("check-body-file-list: the body and the head disagree. A commit that carries a file the body does not name is how a landed fix gets reverted - look at each one before pushing.");
  if (subjectProblems.length > 0) {
    say(`check-body-file-list: and ${subjectProblems.length} commit(s) do not end in (#${pull}). Amend each subject to name this pull - the number is the only thing that maps a landed commit back to it.`);
  }
  process.exit(1);
}
say("check-body-file-list: the body names exactly the files this head changes, and every commit names this pull.");

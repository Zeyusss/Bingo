#!/usr/bin/env node
// Do the shas in a pull request body still mean something?
//
//   GITHUB_TOKEN=... node scripts/check-body-shas.mjs --pull 2779 [--head <sha>]
//
// Two stale shas got into a body on 25 Dec: `git diff --name-status 2e4ce511..610b38c` in the
// file-list header, and `Provenance: head 610b38c0..., patch-id 3df2fac3..., 58 insertions` in
// the provenance line. Both were left by edits applied to a copy of the body older than the last
// PATCH. Neither broke a gate - the file list under the header was right and the provenance line
// was prose - and both sent a reader to a head that no longer existed.
//
// The rules and their parsing live in scripts/lib/body-shas.js so a case can drive them without
// a token, a network or a clone; tests/unit/body-shas-check.spec.ts is that case.
//
// Exit 0 when every sha means something, 1 when one does not, 2 when the check could not run.
// A check that could not run is never a pass.
//
// The discipline this replaces, for the record: fetch the body at edit time, edit that copy,
// scan it, PATCH. The scan is what this script does; the fetch-and-edit part is still a person's.

import { execFileSync } from "child_process";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { checkBodyShas } = require("./lib/body-shas.js");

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

const git = (gitArgs) => {
  try {
    return execFileSync("git", gitArgs, { encoding: "utf8" });
  } catch (error) {
    stop(2, `check-body-shas: git ${gitArgs.join(" ")} failed (${error?.status ?? "no status"}): ${String(error?.stderr ?? error?.message ?? error).trim().split("\n")[0]}`);
  }
};

if (!pull) stop(2, "check-body-shas: --pull <number> is required.");
if (!token) stop(2, "check-body-shas: no GITHUB_TOKEN/GH_TOKEN in the environment, so the body cannot be read.");

const api = async (path) => {
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      headers: { Authorization: `token ${token}`, Accept: "application/vnd.github+json" },
    });
  } catch (error) {
    stop(2, `check-body-shas: ${path} could not be reached (${error?.message ?? error}).`);
  }
  if (!res.ok) stop(2, `check-body-shas: ${path} answered ${res.status}.`);
  return res.json();
};

const pullRequest = await api(`/pulls/${pull}`);
const head = headOverride ?? pullRequest.head.sha;
const base = pullRequest.base.sha;

// The tree and the patch-id are read from the clone: a body that names them is only right about
// the change if the change is the one the head holds. A head the clone does not have is exit 2,
// the same rule as the file-list check.
const tree = git(["rev-parse", `${head}^{tree}`]).trim();
const patchId = execFileSync("bash", ["-lc", `git diff ${base}..${head} | git patch-id --stable | awk '{print $1}'`], {
  encoding: "utf8",
  cwd: process.cwd(),
}).trim();

const known = { head, base, tree, patchId };

// A verdict's own head is the one value a signature is checked against, so it has to be an object
// this clone holds: a typo or a stale sha in a signature is a value nobody can check, and excusing
// it with the rest of the block would be a hole. The tree and the patch-id are shape-checked inside
// the rules instead - resolving the tree would add a second way to fail on a clone that lacks the
// object without adding anything the head and the range's own patch-id do not already pin, and a
// patch-id is computed from a diff rather than stored, so there is nothing in git to resolve.
const resolves = (sha, kind) => {
  try {
    const type = execFileSync("git", ["cat-file", "-t", sha], { encoding: "utf8" }).trim();
    return kind === "commit" ? type === "commit" : type === "tree";
  } catch {
    return false;
  }
};

// `pull` is what makes a fence's `--pull` comparable: a quoted run about another pull is evidence,
// and one naming this pull is the body quoting itself, which is a claim.
const { ok, problems, tokens, ranges } = checkBodyShas(pullRequest.body, known, { resolves, pull });

if (!ok) {
  for (const problem of problems) say(`check-body-shas: ${problem.kind} at line ${problem.line}: ${problem.message}`);
  say(`check-body-shas: pull #${pull} head ${head.slice(0, 7)} - ${problems.length} problem(s); the body names a sha that is not this head's change.`);
  process.exit(1);
}

say(
  `check-body-shas: pull #${pull}, head ${head.slice(0, 7)}, base ${base.slice(0, 7)} - ` +
    `${tokens.length} sha token(s), every one of them the head, the base, the tree, the patch-id or in a reviewer's verdict block` +
    `${ranges.length ? `; ${ranges.length} file-list range(s), each ending at ${ranges[ranges.length - 1].head}` : "; no file-list range to check"}.`,
);

#!/usr/bin/env node
// Replay a cut onto a base and build the landing commit, or refuse and stop.
//
// Why this exists: on 2026-12-15 a replay was built by hand in a worktree that still held the
// previous landing's staged tree. The patch never applied - git apply exited 128 - and because
// nothing stopped the sequence, a commit was built from the dirty worktree anyway. What came out
// was an empty commit: the same tree as its parent. The verdict gate refused it for having no
// patch-id to recompute, which is the only reason it did not reach master.
//
// A procedure that lives in someone's hands is one edit away from doing that again, so the
// procedure lives here instead. Every git call throws on a non-zero exit, so nothing continues
// past a failure, and the worktree is asserted clean before the patch goes on rather than after
// a commit exists.
//
// Usage: scripts/replay-patch.mjs <patch-file> <base> <branch> [message-file]
//
//   <patch-file>   a patch from git diff or git format-patch
//   <base>         the commit the replay starts from, normally current master
//   <branch>       the branch to create at <base> and leave the replayed cut on
//   [message-file] the commit message; if omitted, the patch's own Subject line is used
//
// It does not push and does not open anything. What it leaves behind is a clean branch whose
// single commit carries the cut's diff on top of <base>, and a printed tree and patch-id so the
// caller can prove what it is about to push before pushing it.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const fail = (message) => {
  console.error(`refusing: ${message}`);
  process.exit(1);
};

const [patchFile, baseArg, branch, messageArg] = process.argv.slice(2);
if (!patchFile || !baseArg || !branch) {
  console.error("usage: replay-patch.mjs <patch-file> <base> <branch> [message-file]");
  process.exit(2);
}
if (!existsSync(patchFile)) fail(`no patch file at ${patchFile}`);

// The patch is copied out of the worktree before anything touches it, and the message is resolved
// here rather than after the apply. `clean -fd` below removes untracked files, so a caller who
// hands the script a patch living in the repository would lose it between the check above and the
// apply - and a missing message file would be discovered only after the worktree had been reset
// and the patch applied, which is a refusal that leaves work behind.
const staging = mkdtempSync(path.join(tmpdir(), "replay-patch-"));
const stagedPatch = path.join(staging, "cut.patch");
writeFileSync(stagedPatch, readFileSync(patchFile));

const git = (args, options = {}) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();

let base;
try {
  base = git(["rev-parse", `${baseArg}^{commit}`]);
} catch {
  fail(`${baseArg} is not a commit in this repository`);
}

let messageFile = messageArg;
if (!messageFile) {
  const subject = readFileSync(stagedPatch, "utf8")
    .split("\n")
    .map((line) => /^Subject: (.*)$/.exec(line))
    .find(Boolean);
  if (!subject) fail("no message file was given and the patch carries no Subject line");
  messageFile = path.join(staging, "message.txt");
  writeFileSync(messageFile, `${subject[1]}\n`);
}

// A patch or message file that lives inside the worktree cannot be replayed from there: the clean
// below removes untracked files, so the file would be deleted between the check at the top and the
// apply, and keeping it would leave the worktree dirty at the assertion that follows. Refuse before
// anything is touched, naming the file, rather than destroy the copy the caller handed over.
const top = git(["rev-parse", "--show-toplevel"]);
const insideWorktree = [patchFile, messageArg]
  .filter(Boolean)
  .map((file) => path.relative(top, path.resolve(file)))
  .filter((rel) => rel && !rel.startsWith("..") && !path.isAbsolute(rel));
if (insideWorktree.length) {
  fail(
    `${insideWorktree.join(", ")} lives inside the worktree that is about to be cleaned, which would delete it: keep the patch and the message outside ${top}`,
  );
}

// The branch is created at the base and the worktree is forced back to it. Anything a previous
// step left staged or untracked is removed here, and the result is checked rather than assumed.
git(["checkout", "-q", "-B", branch, base]);
git(["reset", "-q", "--hard", base]);

git(["clean", "-qfd"]);
const dirty = git(["status", "--porcelain"]);
if (dirty) fail(`the worktree is not clean after reset --hard and clean -fd:\n${dirty}`);
console.log(`clean worktree at ${base}, branch ${branch}`);

// execFileSync throws on a non-zero exit, so a failed apply ends the script here: no commit is
// ever built from a worktree the patch did not land in.
git(["apply", "--index", "--3way", stagedPatch], { stdio: ["ignore", "pipe", "pipe"] });
console.log("patch applied");

const tree = git(["write-tree"]);

const authorName = process.env.REPLAY_AUTHOR_NAME ?? "Zeyad  Ali";
const authorEmail = process.env.REPLAY_AUTHOR_EMAIL ?? "dght839@gmail.com";

const commit = execFileSync("git", ["commit-tree", tree, "-p", base, "-F", messageFile], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
    GIT_COMMITTER_DATE: new Date().toString(),
  },
}).trim();

git(["reset", "-q", "--hard", commit]);

const diff = execFileSync("git", ["diff", base, commit], {
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
});
const patchId = execFileSync("git", ["patch-id", "--stable"], { encoding: "utf8", input: diff })
  .trim()
  .split(/\s+/)[0];

console.log(`commit   ${commit}`);
console.log(`tree     ${tree}`);
console.log(`parent   ${base}`);
console.log(`patch-id ${patchId}`);
console.log("verify the patch-id above against the signed one before pushing anything");

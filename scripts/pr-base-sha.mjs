#!/usr/bin/env node
// Which commit is this pull request based on, read from the pull request now.
//
// The verdict gate measures a cut from `--base`, and the workflow took that value from the event
// payload (`github.event.pull_request.base.sha`). The body and the comments beside it are read
// live, and the comment above that read says why: a re-run replays the payload, so a check that
// reads the snapshot while fetching the head fresh refuses a correct verdict (#2344). The base had
// the same defect with a worse symptom. On a re-run, or on any event created before a cut was
// re-parented, the payload's base is the master tip as of that event while the head is fetched
// live from `refs/pull/N/head`. The gate then measures the landing diff from a base the head never
// had, that diff contains every commit landed since, and it refuses signatures that name exactly
// the right content with "the diff being merged is not the diff this verdict names". #3071 is the
// instance: with the head's own parent the gate admitted both lines, and with the older master it
// named the files that landed in between.
//
// So the base is read from the pull request. The payload value stays as the fallback for a run
// whose API read fails, and it is used only when it resolves to a commit this clone has. A step
// that can establish neither is a step that cannot check anything: it exits 1 rather than passing
// on a value it did not read, which is the shape the body read already takes.
//
// Usage: node scripts/pr-base-sha.mjs --pr <number> [--payload <sha>]
//   stdout: the base sha, forty characters, nothing else
//   stderr: which source it came from, or why neither could be read
//   exit 0 on a base it resolved, 1 when it has none, 2 on a usage error

import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const value = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const pr = (value("--pr") ?? process.env.PR_NUMBER ?? "").trim();
const payload = (value("--payload") ?? process.env.PR_BASE_SHA ?? "").trim().toLowerCase();

if (!pr) {
  console.error("pr-base-sha: --pr <number> is required; without it there is no pull request to read a base from.");
  process.exit(2);
}

const isSha = (sha) => /^[0-9a-f]{40}$/.test(sha);

const git = (gitArgs) => {
  try {
    return String(execFileSync("git", gitArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).trim();
  } catch {
    return "";
  }
};

// A commit this clone holds, or one it can fetch by sha. A sha the remote no longer serves is not a
// base: the gate would diff against nothing and call it a content mismatch, which is the failure
// this file exists to stop happening for the wrong reason.
const resolves = (sha) => {
  if (!isSha(sha)) return false;
  // `rev-parse --verify` is the question this asks: does this clone hold that commit. The `cat-file -e`
  // that used to open this line could never answer it - the helper returns "" both when git prints
  // nothing and when git fails, and `cat-file -e` prints nothing on success, so the comparison was
  // always equal and the branch behind it was unreachable. A check that cannot fail reads as coverage,
  // which is why it is gone rather than kept beside the one that works.
  if (git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]) !== "") return true;
  try {
    execFileSync("git", ["fetch", "--no-tags", "origin", sha], { stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return false;
  }
  return git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]) !== "";
};

// The pull request's own answer. A read that fails is not an answer, so it falls through to the
// payload rather than becoming an empty base.
let live = "";
try {
  live = String(
    execFileSync("gh", ["pr", "view", pr, "--json", "baseRefOid", "--jq", ".baseRefOid"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  )
    .trim()
    .toLowerCase();
} catch (error) {
  console.error(`pr-base-sha: the pull request's base could not be read (${String(error?.message ?? error).split("\n")[0]}).`);
}

if (isSha(live)) {
  if (resolves(live)) {
    console.error(`pr-base-sha: base ${live} (read from the pull request now).`);
    process.stdout.write(`${live}\n`);
    process.exit(0);
  }
  console.error(`pr-base-sha: the pull request's base is ${live}, and this clone neither holds it nor can fetch it.`);
}

if (isSha(payload)) {
  if (resolves(payload)) {
    console.error(`pr-base-sha: base ${payload} (the event's value - the pull request's own base could not be read).`);
    process.stdout.write(`${payload}\n`);
    process.exit(0);
  }
  console.error(`pr-base-sha: the event's base is ${payload}, and this clone neither holds it nor can fetch it.`);
} else if (payload) {
  console.error(`pr-base-sha: the event's base is ${JSON.stringify(payload)}, which is not a sha.`);
}

// Neither source produced a commit. Passing on the branch tip here is what the workflow used to do,
// and it is the silent answer this cut removes: a tip is not the base a cut was measured from, and
// the gate would then compare two diffs that were never the same pair.
console.error("pr-base-sha: no base could be established, so the gate cannot measure this cut and the step fails rather than passing on a value nobody read.");
process.exit(1);

#!/usr/bin/env node
// The spec type-check, run before the push instead of after it.
//
// The check itself already existed: `scripts/typecheck-changed-specs.js` compiles the specs a
// branch touches and reports TS6133, which is what an unused import is. It was documented as the
// command to run before a push, and three pull request heads in one evening were refused for two
// unused imports each - a fault no reviewer catches by reading, because an unused import is not
// wrong, it is merely unused, and the typecheck job caught it a full cycle later.
//
// So this is the same command, in the one place a lane cannot forget it. It is the hook body
// `scripts/install-pre-push.mjs` writes, and it runs nothing else.
//
// Exit 1 blocks the push and names the file and the code. Exit 2 - the check could not run: no
// origin/master to compare against, no node_modules, prisma generate failed, the compiler did not
// finish - prints what happened and lets the push through. A hook that blocks on an environment
// is a hook people learn to bypass, and a bypassed hook catches nothing.
import { spawnSync } from "node:child_process";

const say = (line) => process.stderr.write(`pre-push: ${line}\n`);

const git = (...args) =>
  spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

const mergeBase = git("merge-base", "origin/master", "HEAD");
if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) {
  say("no origin/master to compare against, so the spec type-check did not run - fetch it and push again");
  process.exit(0);
}
const base = mergeBase.stdout.trim();

const run = spawnSync(
  process.execPath,
  ["--max-old-space-size=2048", "scripts/typecheck-changed-specs.js", "--base", base],
  { stdio: "inherit" },
);

if (run.status === 0) process.exit(0);
if (run.status === 1) {
  say("the specs this branch changes do not type-check, and a push is the wrong place to find that out.");
  say("Each NEW_ERROR above is named with its file and code; TS6133 is an import nothing uses, so delete it or use it.");
  say("Nothing was pushed. `git push --no-verify` skips this once, and the typecheck job will refuse it there instead.");
  process.exit(1);
}
say(`the spec type-check did not run (exit ${run.status ?? "none"}), so this push is going out unchecked by it`);
process.exit(0);

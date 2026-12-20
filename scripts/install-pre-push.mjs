#!/usr/bin/env node
// Installs the pre-push hook that runs the spec type-check, so a lane does not have to remember it.
//
// It runs from `npm ci` through package.json's postinstall. Three things it must not do, each of
// which would be worse than not installing at all:
//
//   1. Fail an install. Every path here exits 0 except a hook it refuses to overwrite, and that is
//      reported rather than thrown - a failing postinstall fails `npm ci`, which would stop every
//      Docker image build.
//   2. Run in CI. The hook is for the machine a person pushes from; a runner installs one and never
//      uses it. CI is detected and skipped.
//   3. Clobber a hook somebody else wrote. The file carries a marker line; a pre-push without it is
//      left exactly as it is, with a line saying so.
//
// A machine can also disable hooks outright - `core.hooksPath=/dev/null` is the usual way, and this
// environment sets exactly that - so a hooks path that is not a writable directory is one line of
// output and an exit 0, never a thrown error.
//
// `git rev-parse --git-path hooks` is used rather than `.git/hooks`, because in a worktree `.git`
// is a file and the hooks live in the common directory - the path a plain join would miss.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const MARKER = "# managed by scripts/install-pre-push.mjs";
const HOOK = `#!/bin/sh
${MARKER} - delete this file to stop it, or run \`node scripts/install-pre-push.mjs\` to put it back.
# The spec type-check CI runs, moved to before the push. Blocks on a finding, warns and passes when
# the check could not run; \`git push --no-verify\` skips it once.
exec node scripts/pre-push-spec-check.mjs
`;

if (process.env.CI) process.exit(0);

const hooksPath = spawnSync("git", ["rev-parse", "--git-path", "hooks"], { encoding: "utf8" });
if (hooksPath.status !== 0 || !hooksPath.stdout.trim()) process.exit(0);

const dir = hooksPath.stdout.trim();
// A machine can disable hooks outright - `core.hooksPath=/dev/null` is the usual way, and it is set
// in this environment - and a hooks path that is not a directory must be a line of output rather
// than a thrown error, because this runs inside postinstall.
try {
  mkdirSync(dir, { recursive: true });
} catch {
  console.log(`install-pre-push: ${dir} is not a hooks directory this can write to, so nothing was installed.`);
  process.exit(0);
}

const file = join(dir, "pre-push");
if (existsSync(file) && !readFileSync(file, "utf8").includes(MARKER)) {
  console.log(`install-pre-push: ${file} is somebody else's hook, so it was left alone.`);
  process.exit(0);
}

try {
  writeFileSync(file, HOOK);
  chmodSync(file, 0o755);
} catch (error) {
  console.log(`install-pre-push: ${file} could not be written (${error.code ?? error.message}), so nothing was installed.`);
  process.exit(0);
}
console.log(`install-pre-push: the spec type-check now runs before a push (${file}).`);

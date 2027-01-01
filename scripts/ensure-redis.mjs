#!/usr/bin/env node
// Build the redis-server the unit suites start for themselves, where they already look for it.
//
// Four suites start a real Redis because a mock cannot show what they assert: a frame crossing
// between two socket servers, whether the limiters' Lua scripts run, and which key a limiter actually
// writes. Without the binary they fail hard, naming REDIS_TEST_BIN - deliberately, because a suite
// that quietly skips itself is how the guarantee stops being tested.
//
// CI used to build the binary inline, in an eight-line shell block that `run-main-gates` reported as
// not selected, so the tool judged a tree whose suites needed something the tool never installed. On
// 2026-12-31 that read as four tree failures on a box with no redis-server, every other suite green.
// This script is that step as one command: CI runs it, the tool selects it and lists it with this
// command under it, and both end up with the binary at `/tmp/redis-<version>/src/redis-server`, which
// is the path the suites already probe as a last resort.
//
// The build is the one CI already trusts: the tarball comes from download.redis.io, and the digest is
// a literal in this file rather than a .sha256 fetched from the same host in the same run, because
// whoever controls the tarball controls a checksum served beside it.
//
//   node scripts/ensure-redis.mjs           use a binary that is here, build one otherwise
//   node scripts/ensure-redis.mjs --check   say which of those it would do, and build nothing
//
// Exit 0 when a usable binary is here or was built, 3 under --check when none is, 1 when the build
// itself fails. The path is also written to $GITHUB_ENV when that file is named, so CI's later steps
// inherit REDIS_TEST_BIN without a second line of shell.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";

const VERSION = "7.2.5";
const DIGEST = "5981179706f8391f03be91d951acafaeda91af7fac56beffb2701963103e423d";
const SOURCE = `https://download.redis.io/releases/redis-${VERSION}.tar.gz`;
const TARBALL = join("/tmp", `redis-${VERSION}.tar.gz`);
// Where the build lands. Overridable so a case can ask what the script would do without a binary
// that another run already put at the default path.
const ROOT = process.env.REDIS_TEST_ROOT || join("/tmp", `redis-${VERSION}`);
const BIN = join(ROOT, "src", "redis-server");

const checkOnly = process.argv.includes("--check");

/** A binary that answers `--version` is the only thing this script will hand back. */
const usable = (path) => {
  if (!path || !existsSync(path)) return false;
  try {
    execFileSync(path, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const onPath = () =>
  (process.env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .map((dir) => join(dir, "redis-server"));

const announce = (path) => {
  console.log(`redis-server ready: ${path}`);
  // CI reads this file to pass an env var between steps. Written rather than echoed so the step's
  // run block stays one command, which is what lets the gates tool select it at all.
  const githubEnv = process.env.GITHUB_ENV;
  if (!githubEnv) return;
  // `$GITHUB_ENV` is a command file - one assignment per line - so a newline in the value ends the
  // assignment and writes a second line into every later step of the job. The value here can be
  // `REDIS_TEST_BIN` from the environment, which this script did not choose, so it is refused rather
  // than escaped: a path with a newline in it is not a path, and the step fails rather than carrying
  // a line nobody wrote.
  if (/[\r\n]/.test(path)) {
    console.error(
      `ensure-redis: refusing to write ${JSON.stringify(path)} to $GITHUB_ENV - the value contains a newline, and that file is one assignment per line.`,
    );
    process.exit(1);
  }
  writeFileSync(githubEnv, `REDIS_TEST_BIN=${path}\n`, { flag: "a" });
};

const existing = [process.env.REDIS_TEST_BIN, ...onPath(), BIN].find(usable);
if (existing) {
  announce(existing);
  process.exit(0);
}

if (checkOnly) {
  console.log(`redis-server missing: nothing in REDIS_TEST_BIN, on PATH, or at ${BIN}`);
  console.log(`would build ${VERSION} from ${SOURCE} and verify sha256 ${DIGEST}`);
  process.exit(3);
}

const run = (command, args, what) => {
  try {
    execFileSync(command, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  } catch (error) {
    const out = `${error.stdout ?? ""}${error.stderr ?? ""}`.trim().split("\n").slice(-8).join("\n");
    console.error(`ensure-redis: ${what} failed (${command} ${args.join(" ")})`);
    if (out) console.error(out);
    process.exit(1);
  }
};

// The tarball carries `redis-<version>/` at its top, and the extraction below is into /tmp, so a
// build only lands where `make` looks when ROOT is the default. REDIS_TEST_ROOT exists so a case can
// point the probe at a root with no binary and see the missing-binary path; it is not a way to move
// the build. Said here rather than left to a `make` error naming a directory the tar never filled.
if (ROOT !== join("/tmp", `redis-${VERSION}`)) {
  console.error(
    `ensure-redis: REDIS_TEST_ROOT is ${ROOT}, and the build extracts ${`redis-${VERSION}`} into /tmp, so a build here would run make in a directory nothing was extracted into. Unset it to build, or leave the default root and let a case move the probe instead.`,
  );
  process.exit(1);
}

console.log(`redis-server not found here; building ${VERSION} from ${SOURCE}`);
rmSync(TARBALL, { force: true });
run("curl", ["-fsSL", "--proto", "=https", "--tlsv1.2", "--retry", "3", SOURCE, "-o", TARBALL], "the download");

const digest = createHash("sha256").update(readFileSync(TARBALL)).digest("hex");
if (digest !== DIGEST) {
  console.error(`ensure-redis: the tarball's sha256 is ${digest}, not the pinned ${DIGEST}`);
  process.exit(1);
}

mkdirSync(dirname(ROOT), { recursive: true });
run("tar", ["-xzf", TARBALL, "-C", "/tmp"], "the extraction");
run("make", ["-C", ROOT, `-j${Math.max(1, cpus().length)}`, "redis-server"], "the build");

if (!usable(BIN)) {
  console.error(`ensure-redis: the build finished and ${BIN} does not answer --version`);
  process.exit(1);
}
announce(BIN);

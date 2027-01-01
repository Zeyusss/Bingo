// The script that builds the redis-server four unit suites start for themselves.
//
// The suites throw when the binary is absent, on purpose: a suite that quietly skips itself is how the
// guarantee stops being tested. That makes the binary a requirement of the run rather than of the
// machine, which is why CI builds it - and why `run-main-gates` had to stop judging a tree it had not
// installed it for.
//
// These cases never download anything. The first gives the script a binary that answers `--version`
// and asserts it is used as it stands; the second takes every binary away and asks what it would do.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(__dirname, "../../scripts/ensure-redis.mjs");

const run = (args: string[], env: Record<string, string>): { status: number; out: string } => {
  try {
    // `process.execPath` rather than `node`: these cases set PATH themselves, and a bare `node`
    // would not be found on it - the failure would look like the script's rather than the harness's.
    const out = execFileSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    return { status: 0, out };
  } catch (error) {
    const e = error as { status: number; stdout?: string; stderr?: string };
    return { status: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

describe("ensure-redis", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ensure-redis-"));
    mkdirSync(join(root, "bin"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("uses a binary that is already here and builds nothing", () => {
    const bin = join(root, "bin", "redis-server");
    writeFileSync(bin, "#!/bin/sh\necho 'Redis server v=7.2.5'\n", { mode: 0o755 });
    const { status, out } = run([], { REDIS_TEST_BIN: bin, PATH: join(root, "bin") });
    expect(status).toBe(0);
    expect(out).toContain(`redis-server ready: ${bin}`);
    // The one thing a case can check without the network: it did not start a download.
    expect(out).not.toContain("building");
  });

  it("says what it would build, and builds nothing, when there is no binary anywhere", () => {
    // REDIS_TEST_ROOT points the script's own output path at this case's directory: the default is
    // where a real build puts the binary, and a box that has one would answer 0 and pass a case about
    // a box that does not.
    const { status, out } = run(["--check"], {
      REDIS_TEST_BIN: join(root, "missing"),
      PATH: join(root, "bin"),
      REDIS_TEST_ROOT: join(root, "redis-root"),
    });
    expect(status).toBe(3);
    expect(out).toContain("redis-server missing");
    expect(out).toContain("would build 7.2.5");
    // The digest is the part that has to be visible: it is a literal in the script rather than a
    // checksum fetched beside the tarball, and a reader checking that claim should not have to open it.
    expect(out).toContain("5981179706f8391f03be91d951acafaeda91af7fac56beffb2701963103e423d");
  });

  it("writes the path where CI's later steps read it", () => {
    const bin = join(root, "bin", "redis-server");
    writeFileSync(bin, "#!/bin/sh\necho 'Redis server v=7.2.5'\n", { mode: 0o755 });
    const envFile = join(root, "github-env");
    writeFileSync(envFile, "");
    const { status } = run([], { REDIS_TEST_BIN: bin, PATH: join(root, "bin"), GITHUB_ENV: envFile });
    expect(status).toBe(0);
    const written = require("node:fs").readFileSync(envFile, "utf8");
    expect(written).toContain(`REDIS_TEST_BIN=${bin}`);
  });
});

// The Redis install step, in both workflows that carry one: the E2E flow's and the
// unit job's.
//
// Both steps ran `apt-get update` and then installed redis-server, and in both the
// refresh is what varies between a green and a red attempt. On 2026-12-09 the E2E
// step failed at 20:03 (run 48393132810) and the four steps after it were skipped,
// so the suite did not run and the run reported a red step rather than a red test.
// The unit job's step failed at 20:34 (run 48399030974, job "main") with "Package
// 'redis-server' has no installation candidate" after its own refresh, and the
// unit suites never started.
//
// The step now asks the index for a candidate rather than trusting whatever sources
// the image shipped, names the Ubuntu archive itself when there is none, and fails
// with apt's own output when three attempts still leave no binary.
//
// One case here is a regression pin with a scar behind it: the candidate test was
// `apt-cache policy redis-server | grep -q 'Candidate: [0-9]'` under `set -o
// pipefail`. grep -q exits the moment it matches, apt-cache dies of SIGPIPE, and
// pipefail reports the pipeline as failed for a search that succeeded - so on run
// 48607922378 all three attempts read "no candidate" while `apt-cache policy` ended
// the step printing one. A stub that returns three lines cannot see that; only a
// listing large enough to fill the pipe can. The case below pins the shape instead:
// no pipe anywhere in the candidate test.
import fs from "fs";
import path from "path";

const read = (name: string) =>
  fs.readFileSync(path.join(__dirname, "../../.github/workflows", name), "utf8");

type Workflow = { file: string; step: string; exportsBin: boolean };

// ci.yml is no longer in this list: its unit job builds redis-server from source instead
// of installing it from apt, because the apt route went red twice on 2026-12-14 after three
// attempts, a retry loop and a hand-added archive source, and `main` is a required check -
// so while it was red every pull request in the queue was blocked behind a package the
// runner's index did not carry. The build step is pinned by the cases at the bottom of this
// file; the apt cases below still apply to the E2E flow, which keeps its install.
const WORKFLOWS: Workflow[] = [
  { file: "e2e.yml", step: "Install Redis for the live-badge spec", exportsBin: true },
];

// The block of the workflow one step owns: its `- name:` line and everything under
// it, up to the next step or comment block at the same indent. A step that loses
// its name is not this step, and the caller says so rather than testing an empty
// string.
const stepBody = (source: string, name: string): string => {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  if (start === -1) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {6}(- |# )/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
};

const code = (body: string): string[] =>
  body.split("\n").filter((line) => !line.trim().startsWith("#"));

// The body of a shell function the step defines, so a case can read the candidate
// test on its own instead of searching the whole step for a pattern.
const shellFunction = (commands: string, name: string): string => {
  const start = commands.indexOf(`${name}() {`);
  if (start === -1) return "";
  const end = commands.indexOf("\n", commands.indexOf("}", start));
  return commands.slice(start, end === -1 ? undefined : end);
};

describe.each(WORKFLOWS)("the Redis install step in $file", (workflow: Workflow) => {
  const body = stepBody(read(workflow.file), workflow.step);
  // The commands, without the comments that explain them: the comments name
  // `apt-get update` and `grep -q` too, and a pin on shape has to read the step.
  const commands = code(body).join("\n");

  it("is still the step this file is about", () => {
    expect(body).not.toBe("");
    expect(body).toContain("--no-install-recommends redis-server");
  });

  it("asks for a candidate without a pipeline that can invert the answer", () => {
    const candidate = shellFunction(commands, "have_candidate");
    // The function has to exist and have a body: an empty string would make every
    // assertion below pass on nothing.
    expect(candidate).toContain("apt-cache policy redis-server");
    // No pipe at all, `||` aside. `grep -q` closing the pipe is what reddened run
    // 48607922378 with a candidate installed and available.
    expect(candidate.replace(/\|\|/g, "")).not.toContain("|");
    expect(candidate).toContain("Candidate: ");
    // And it has to return a status the loop can branch on.
    expect(candidate).toMatch(/return 0/);
    expect(candidate).toMatch(/return 1/);
  });

  it("names the Ubuntu archive itself when the image's own sources have no candidate", () => {
    const fallback = shellFunction(commands, "add_archive_source");
    expect(fallback).toContain("archive.ubuntu.com");
    // The codename comes from the image, not from a hard-coded release name that
    // would rot the next time the runner image moves.
    expect(fallback).toContain("VERSION_CODENAME");
    expect(fallback).toContain("universe");
    // Called only on the "no candidate" path, and the refresh follows it: naming a
    // source without refreshing leaves the index it was meant to change untouched.
    const branch = commands.indexOf("if ! have_candidate; then");
    expect(branch).toBeGreaterThan(-1);
    expect(commands.indexOf("add_archive_source", branch)).toBeGreaterThan(branch);
  });

  it("retries the install a bounded number of times instead of failing the job on one attempt", () => {
    expect(body).toMatch(/for attempt in 1 2 3; do/);
    // The loop leaves as soon as the install works, so a retry does not reinstall.
    expect(body).toMatch(/if have_candidate && sudo apt-get install[^\n]*; then\n\s*break/);
    // Each failed attempt says so in the log, so a red run names what happened.
    expect(body).toContain("::warning::");
  });

  it("refreshes on every attempt after the first, and not before the first", () => {
    // A stale index can list a candidate and then 404 on the download. Keying the
    // refresh on "no candidate" alone leaves that state unrecoverable, because it
    // has a candidate every time it is asked.
    expect(commands).toContain('{ have_candidate && [ "$attempt" = 1 ]; } || refresh');
  });

  it("cannot fail the job on the index refresh alone", () => {
    // The refresh is what varies: it can exit 0 and still leave apt with no
    // candidate for redis-server, which is the failure the unit job hit at 20:34.
    const refresh = commands.split("\n").filter((line) => line.includes("apt-get update"));
    expect(refresh).toHaveLength(1);
    // Non-fatal, so its exit code cannot take the step down with it.
    expect(refresh[0]).toContain("||");
    // Called inside the loop, so a retry refreshes again before it installs.
    const loop = commands.indexOf("for attempt in");
    expect(commands.indexOf("refresh", loop)).toBeGreaterThan(loop);
  });

  it("still fails the step when the install never works, so a retry cannot turn it green", () => {
    const loop = commands.indexOf("for attempt in");
    const check = commands.indexOf("redis-server --version");
    // The gate comes after the loop, not inside it: a missing binary reaches it.
    expect(loop).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(loop);
    // And it says why, with apt's own output, instead of exiting 127 on a command
    // that was never installed.
    const gate = commands.slice(commands.indexOf("command -v redis-server", loop), check);
    expect(gate).toContain("::error::");
    expect(gate).toContain("apt-cache policy redis-server");
    expect(gate).toContain("exit 1");
    if (workflow.exportsBin) {
      const exportBin = commands.indexOf("REDIS_TEST_BIN=$(command -v redis-server)");
      expect(exportBin).toBeGreaterThan(check);
    }
  });
});

// The unit job builds redis-server from source now. What these cases pin is the three
// things that make that a fix rather than a way around the check: the binary comes from
// redis's own download host at a named version, it is exported where the four suites look
// (REDIS_TEST_BIN), and the suite still runs - a gate that skips the thing it cannot run is
// how a red job becomes a green lie.
describe("the Redis build step in ci.yml", () => {
  const ci = read("ci.yml");
  const body = stepBody(ci, "Build redis-server for the unit suites that start their own Redis");
  const commands = code(body).join("\n");

  it("is the step this file is about, and it no longer installs from apt", () => {
    expect(body).not.toBe("");
    expect(commands).toContain("download.redis.io");
    expect(commands).toMatch(/version=7\.\d+\.\d+/);
    expect(commands).toContain("redis-server");
    // No apt anywhere in this step: apt is what failed, and a fallback back to it would
    // put the queue behind the same package again.
    expect(commands).not.toContain("apt-get install");
    expect(commands).not.toContain("apt-cache");
  });

  it("exports the binary where the four suites look for it", () => {
    expect(commands).toContain("REDIS_TEST_BIN=");
    expect(commands).toContain("$GITHUB_ENV");
    // The path the specs probe as a last resort, so a runner that ignores the export still
    // finds the build.
    expect(commands).toMatch(/\/tmp\/redis-\$\{version\}\/src\/redis-server/);
  });

  it("checks the tarball's digest before it compiles it", () => {
    // A literal, not a .sha256 fetched from the same host in the same run: whoever controls
    // the tarball controls a checksum served beside it, and this step compiles what it
    // downloads in the job that gates master.
    const digest = commands.match(/[0-9a-f]{64}/g) ?? [];
    expect(digest.length).toBeGreaterThan(0);
    expect(commands).toContain("sha256sum -c -");
    // The digest has to be the one checked against the file that was downloaded, and the
    // check has to sit between the download and the unpack, or it guards nothing.
    const check = commands.indexOf("sha256sum -c -");
    expect(commands.indexOf("curl ")).toBeLessThan(check);
    expect(check).toBeLessThan(commands.indexOf("tar -xzf"));
    // And the download is pinned to https with a bounded retry rather than a bare fetch.
    expect(commands).toContain("--proto '=https'");
    expect(commands).toContain("--retry 3");
  });

  it("cannot be skipped or made non-fatal without reddening this file", () => {
    // This step is the single point every push to main passes through, and the failure it
    // prevents is a green run that tested nothing. A skip key changes no command, so every
    // case above stays green under it: at a3d6f76b2, with `if: ${{ false }}` inserted under
    // the step name, this file was 11 of 11 before this case existed.
    expect(body).not.toMatch(/^\s*if:/m);
    expect(body).not.toMatch(/^\s*continue-on-error:/m);
  });

  it("still runs the unit suite after the build, and never skips it", () => {
    const buildAt = ci.indexOf("Build redis-server for the unit suites");
    const unitAt = ci.indexOf("npm run test:unit");
    expect(buildAt).toBeGreaterThan(-1);
    expect(unitAt).toBeGreaterThan(buildAt);
    // The build fails the job if it cannot produce a binary; nothing skips the suite when
    // it is missing, which is the guarantee the four specs themselves make.
    expect(body).toContain("set -euo pipefail");
  });
});

// The same class of failure as the build step above, on the other workflow that carries a
// Redis step: a skip key or `continue-on-error` changes no command, so every case in this
// file stays green under it. At 0759da12, with `if: ${{ false }}` inserted under e2e.yml's
// step name, this file was 12 of 12 - the gap the build step's case does not reach, because
// it reads ci.yml's body and not this one.
describe.each(WORKFLOWS)("the Redis install step in $file cannot be skipped or made non-fatal", (workflow: Workflow) => {
  const body = stepBody(read(workflow.file), workflow.step);

  it("is the step this file is about", () => {
    // A renamed step would make the two assertions below vacuous, so the body is asserted
    // before it is read: an empty string matches neither pattern.
    expect(body).not.toBe("");
  });

  it("carries no skip key and no continue-on-error", () => {
    // The shell's own `if [` cannot match: the pattern requires the colon.
    expect(body).not.toMatch(/^\s*if:/m);
    expect(body).not.toMatch(/^\s*continue-on-error:/m);
  });
});

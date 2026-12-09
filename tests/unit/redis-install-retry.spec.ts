// The Redis install step, in both workflows that carry one: the E2E flow's and the
// unit job's.
//
// Both steps ran `apt-get update` and then installed redis-server, and in both the
// refresh is what varies between a green and a red attempt. On 2026-12-09 the E2E
// step failed at 20:03 (run 48393132810) and the four steps after it were skipped,
// so the suite did not run and the run reported a red step rather than a red test.
// The unit job's step failed at 20:34 (run 48399030974, job "main") with "Package
// 'redis-server' has no installation candidate" after its own refresh, and the
// unit suites never started. Both steps had passed earlier on the same image, at
// 19:51, and the E2E step again at 20:04.
//
// The fix is the same in both files, so the pin is the same for both: the refresh
// cannot fail the step, the install is retried a bounded number of times, and the
// version check still gates it, so an install that never works still fails the job.
// Reverting either step to what it was reds the cases for that file.
import fs from "fs";
import path from "path";

const read = (name: string) =>
  fs.readFileSync(path.join(__dirname, "../../.github/workflows", name), "utf8");

type Workflow = { file: string; step: string; exportsBin: boolean };

const WORKFLOWS: Workflow[] = [
  { file: "e2e.yml", step: "Install Redis for the live-badge spec", exportsBin: true },
  {
    file: "ci.yml",
    step: "Install redis-server for the unit suites that start their own Redis",
    exportsBin: false,
  },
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

describe.each(WORKFLOWS)("the Redis install step in $file", (workflow: Workflow) => {
  const body = stepBody(read(workflow.file), workflow.step);
  // The commands, without the comments that explain them: the comment above the
  // loop names `apt-get update` too, and a pin on order has to read the step.
  const commands = code(body).join("\n");

  it("is still the step this file is about", () => {
    expect(body).not.toBe("");
    expect(body).toContain("--no-install-recommends redis-server");
  });

  it("retries the install a bounded number of times instead of failing the job on one attempt", () => {
    expect(body).toMatch(/for attempt in 1 2 3; do/);
    // The loop leaves as soon as the install works, so a retry does not reinstall.
    expect(body).toMatch(/if sudo apt-get install[^\n]*; then\n\s*break/);
    // Each failed attempt says so in the log, so a red run names what happened.
    expect(body).toContain("::warning::");
  });

  it("cannot fail the job on the index refresh alone", () => {
    // The refresh is what varies: it can exit 0 and still leave apt with no
    // candidate for redis-server, which is the failure the unit job hit at 20:34.
    const refresh = commands.split("\n").filter((line) => line.includes("apt-get update"));
    expect(refresh).toHaveLength(1);
    // Non-fatal, so its exit code cannot take the step down with it.
    expect(refresh[0]).toContain("||");
    // Inside the loop, so a retry refreshes again before it installs.
    expect(commands.indexOf("apt-get update")).toBeGreaterThan(commands.indexOf("for attempt in"));
  });

  it("still fails the step when the install never works, so a retry cannot turn it green", () => {
    const loop = commands.indexOf("for attempt in");
    const check = commands.indexOf("redis-server --version");
    // The gate comes after the loop, not inside it: a missing binary reaches it.
    expect(loop).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(loop);
    if (workflow.exportsBin) {
      const exportBin = commands.indexOf("REDIS_TEST_BIN=$(command -v redis-server)");
      expect(exportBin).toBeGreaterThan(check);
    }
  });
});

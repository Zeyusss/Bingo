// The gates tool's population is a filter, and a filter that drops a step prints nothing about it.
// On 2026-12-29 that silence was the finding: a row of 33 PASS read as "the job's gates passed"
// while the unit suite - the step that judges the whole spec tree - was outside the population and
// was not named anywhere in the output. The reason the drop was invisible is that it was not a SKIP:
// a SKIP says a step was chosen and could not run, and this was a step never chosen at all.
//
// These cases hold the list that closes it, in both directions: the steps that matter are named, and
// a step the tool does select is not in the list. They drive the tool's own command line rather than
// an exported function, because the sentence a reader sees is the thing being fixed.
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const TOOL = join(__dirname, "../../tools/run-main-gates.mjs");

const list = (): string => execFileSync("node", [TOOL, "--list"], { encoding: "utf8" });

// A run, narrowed to one step so the case stays cheap. `--only` narrows the population this tool
// runs; it must not narrow the list of what it did not judge, or the statement would be about the
// invocation rather than about the job.
const listWithOnly = (): string =>
  execFileSync("node", [TOOL, "--list", "--only", "Every check script is wired or declared"], { encoding: "utf8" });

const oneStepRun = (): string =>
  execFileSync("node", [TOOL, "--only", "Every check script is wired or declared"], { encoding: "utf8" });

const unselectedLines = (out: string): string[] => out.split("\n").filter((line) => line.includes("not selected"));

describe("the gates tool names the steps it did not select", () => {
  it("selects the unit suite, which the population used to drop for carrying no `node scripts/` line", () => {
    const out = list();
    // The step that judges the whole spec tree runs `npm run test:unit ... | tee <log>`. It carries no
    // `node` token and no `scripts/` token, so the population left it out, the tool never ran it, and
    // its FAIL branch never saw jest output - the reason the case formatter had no caller. The line
    // that says it is selected is its name on a line of its own; the unselected report must not name
    // it, because a step named in both lists is the accounting this file exists to keep straight.
    expect(out.split("\n")).toContain("Unit suite");
    expect(unselectedLines(out).some((entry) => entry.includes("Unit suite"))).toBe(false);
  });

  it("names the setup steps the job cannot run without, so a green is not read as a full job", () => {
    const lines = unselectedLines(list());
    expect(lines.some((line) => line.includes("npm ci"))).toBe(true);
    expect(lines.some((line) => line.includes("prisma generate"))).toBe(true);
  });

  it("lists as many steps as its header claims, and names each one rather than numbering it", () => {
    const out = list();
    const header = out.split("\n").find((line) => /were NOT selected/.test(line));
    expect(header).toBeDefined();
    const claimed = Number(header!.match(/(\d+) of the main job's/)?.[1]);
    const lines = unselectedLines(out);
    expect(lines).toHaveLength(claimed);
    // A step the workflow left unnamed still gets the command it runs. "step 3" alone would be the
    // same silent drop wearing a label.
    for (const line of lines) {
      expect(line.replace(/^\s*not selected\s+step \d+\s+/, "").trim().length).toBeGreaterThan(0);
    }
  });

  it("prints the list on a run as well as under --list, because a green is what a reader acts on", () => {
    const out = oneStepRun();
    expect(out).toContain("Every check script is wired or declared");
    // The list still prints on a run; the step it names changed when the suite joined the population,
    // so this asserts the shape rather than the old example - a step the job needs and this tool does
    // not run is named, and the suite is not among them.
    expect(unselectedLines(out).some((line) => line.includes("npm ci"))).toBe(true);
    expect(unselectedLines(out).some((line) => line.includes("Unit suite"))).toBe(false);
  });

  it("closes the arithmetic under --only: selected + filtered + unselected is the job's step count", () => {
    // The numbers a reader adds. Under a filter the header used to say "1 selected" beside "10 of the
    // job's 47 were NOT selected", which is a job of 11 - a sentence about the invocation wearing the
    // job's name. The filtered count is printed so this sum is the one the output itself supports.
    const out = oneStepRun();
    const selected = Number(out.match(/(\d+) selected from the workflow's main job/)?.[1]);
    const filtered = Number(out.match(/(\d+) of the (\d+) steps this tool selects were not run/)?.[1]);
    const unselected = Number(out.match(/(\d+) of the main job's (\d+) steps were NOT selected/)?.[1]);
    const job = Number(out.match(/(\d+) of the main job's (\d+) steps were NOT selected/)?.[2]);
    expect([selected, filtered, unselected, job].every((n) => Number.isFinite(n))).toBe(true);
    expect(selected + filtered + unselected).toBe(job);
  });

  it("closes the same arithmetic under --list --only, where no step runs at all", () => {
    const out = listWithOnly();
    const selected = Number(out.match(/(\d+) step\(s\) selected from the main job/)?.[1]);
    const filtered = Number(out.match(/(\d+) of the (\d+) steps this tool selects were not run/)?.[1]);
    const unselected = Number(out.match(/(\d+) of the main job's (\d+) steps were NOT selected/)?.[1]);
    const job = Number(out.match(/(\d+) of the main job's (\d+) steps were NOT selected/)?.[2]);
    expect([selected, filtered, unselected, job].every((n) => Number.isFinite(n))).toBe(true);
    expect(selected + filtered + unselected).toBe(job);
  });

  it("does not list a step the tool does select", () => {
    const out = list();
    const lines = unselectedLines(out);
    const selected = out.split("\n").find((line) => /Every check script is wired or declared/.test(line));
    expect(selected).toBeDefined();
    expect(lines.some((line) => line.includes("Every check script is wired or declared"))).toBe(false);
  });
});

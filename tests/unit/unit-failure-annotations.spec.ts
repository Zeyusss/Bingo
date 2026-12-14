// The unit step's failure annotation, in ci.yml's `main` job.
//
// GitHub's annotation for a failed step is "Process completed with exit code 1" with an
// empty title, and it does not carry the step's name whatever the step is called. On
// d120410e (2026-12-14, check-run 150630196393) that was the whole of what the check page
// said: no step, no case, no file. The finding behind it - a guard-manifest entry naming an
// unlisted script - sat in a log of fifteen thousand lines, and the job already had around
// thirty named steps, so naming the steps was never the missing piece.
//
// The fix is the one e2e.yml already uses for the integration suite: capture the step's
// output, and on failure read the capture through scripts/name-failing-cases.js, which
// prints one `::error::` per failing case. These cases pin the wiring, not the script - the
// script has its own spec - because the wiring is what a later edit silently drops.
//
// What no case here can show is that GitHub renders the annotations. That is only true on a
// real run, which is why the pull request carries a deliberate failure and its check run as
// the proof rather than this file.
import fs from "fs";
import path from "path";

const ci = fs.readFileSync(path.join(__dirname, "../../.github/workflows/ci.yml"), "utf8");

// The block of the workflow one step owns: its `- name:` line and everything under it, up
// to the next step or comment block at the same indent. A step that loses its name is not
// this step, and the caller says so rather than testing an empty string.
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

const LOG = "/tmp/ci-logs/unit.log";

describe("the unit step in ci.yml's main job", () => {
  const body = stepBody(ci, "Unit suite");

  it("is a named step with an id the annotator can gate on", () => {
    expect(body).not.toBe("");
    expect(body).toContain("id: unit");
  });

  it("runs the suite, and captures its output where the annotator reads it", () => {
    expect(body).toContain(`npm run test:unit 2>&1 | tee ${LOG}`);
  });

  it("keeps the suite's exit status rather than tee's", () => {
    // Without pipefail the pipeline reports tee's status, which is 0 whenever it could
    // write - so a red suite would read green and nothing below would ever run.
    expect(body).toContain("set -o pipefail");
    expect(body.indexOf("set -o pipefail")).toBeLessThan(body.indexOf(`tee ${LOG}`));
  });
});

describe("the step that names the failing cases", () => {
  const body = stepBody(ci, "Name the failing cases");

  it("exists, and runs only after a failure", () => {
    expect(body).not.toBe("");
    expect(body).toContain("if: failure()");
  });

  it("reads the unit log through the annotator, in the jest flavour", () => {
    expect(body).toContain(`node scripts/name-failing-cases.js --log ${LOG} --flavour jest`);
  });

  it("is gated on the unit step's own outcome, so a passing log is never read", () => {
    expect(body).toContain("steps.unit.outcome");
    expect(body).toContain('"failure"');
  });

  it("adds no exit status of its own", () => {
    // The annotator decides nothing and the step that failed stays failed. An `exit 1`
    // here would turn a diagnostic into a second failure and hide the first.
    expect(code(body).join("\n")).not.toMatch(/\bexit\s+[1-9]/);
  });
});

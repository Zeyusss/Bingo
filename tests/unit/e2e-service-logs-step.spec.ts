// The e2e job's Service logs step is a diagnostic: it explains a failure and must not add one.
// It read /tmp/e2e/*.log and cat'd the chatting-service log with no guard, so a run whose
// services never started failed at the teardown and the run page named the step that broke
// instead of the one that failed (#1515 fixed it).
//
// What guards the fix is scripts/check-e2e-service-logs.js, which executes the step's own block
// in the filesystem states that matter. These cases hold the half a grep cannot: that the block
// it executes is the workflow's, read at run time, so the day someone edits the workflow the
// check follows the edit instead of testing a copy of what it used to say.
const { extractRunBlock, runBlock, WORKFLOWS, TIMEOUT_MS } = require("../../scripts/check-e2e-service-logs.js");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "../..");
const workflow = readFileSync(join(root, ".github/workflows/e2e.yml"), "utf8");

describe("the block the check executes is the workflow's", () => {
  it("finds the Service logs step in the real workflow", () => {
    const block = extractRunBlock(workflow, "Service logs");
    expect(block.length).toBeGreaterThan(0);
    // The step is the one that reads the run's logs, not a neighbouring step: this is what
    // makes the extraction worth trusting, and it is checked on content the step must have.
    expect(block).toContain("/tmp/e2e/");
  });

  it("follows an edit to the workflow rather than remembering the old body", () => {
    const edited = workflow.replace(
      /( {6}- name: Service logs\n {8}if: always\(\)\n {8}run: \|\n)/,
      "$1          echo \"a line added after the fix\"\n"
    );
    expect(edited).not.toBe(workflow);
    expect(extractRunBlock(edited, "Service logs")).toContain("a line added after the fix");
  });

  it("takes the whole block and stops at the next step", () => {
    const block = extractRunBlock(workflow, "Service logs");
    expect(block).not.toContain("- uses: actions/upload-artifact");
    expect(block.split("\n").every((line: string) => !line.startsWith("      - name:"))).toBe(true);
  });

  it("refuses a workflow with no such step, rather than checking nothing", () => {
    expect(() => extractRunBlock(workflow, "Service logz")).toThrow(/no step named/);
  });

  it("refuses a step with no run block, rather than checking nothing", () => {
    const withoutRun = "      - name: Service logs\n        if: always()\n      - name: Next\n";
    expect(() => extractRunBlock(withoutRun, "Service logs")).toThrow(/no "run: \|" block/);
  });
});

describe("both gating workflows are read, not just the one that was fixed first", () => {
  const files = WORKFLOWS.map((workflow: { file: string }) => workflow.file);

  it("names e2e.yml and ui-e2e.yml", () => {
    expect(files.sort()).toEqual([".github/workflows/e2e.yml", ".github/workflows/ui-e2e.yml"]);
  });

  it("finds a Service logs step in each of them", () => {
    for (const file of files) {
      const text = readFileSync(join(root, file), "utf8");
      const block = extractRunBlock(text, "Service logs");
      expect(block.length).toBeGreaterThan(0);
      expect(block).toContain("/tmp/e2e/");
    }
  });

  it("gives each workflow states of its own, because their /tmp/e2e is not the same place", () => {
    // ui-e2e writes the Stripe stand-in's log before any service starts, so a `.log` existing
    // there does not mean anything came up. A state list shared between the two would test the
    // wrong thing in one of them.
    for (const workflow of WORKFLOWS as { file: string; states: unknown[] }[]) {
      expect(workflow.states.length).toBeGreaterThan(0);
    }
    const uiE2e = (WORKFLOWS as { file: string; states: { name: string }[] }[]).find(
      (workflow) => workflow.file.endsWith("ui-e2e.yml")
    );
    // A guard, not a cast: if the list ever loses its ui-e2e entry this case says so, rather
    // than reaching through a `!` and failing on a property of undefined.
    if (!uiE2e) throw new Error("the workflows list carries no ui-e2e.yml entry");
    expect(uiE2e.states.map((state) => state.name).join(" ")).toContain("stand-in");
  });

  it("gives the child process a deadline, so a step that waits fails instead of hanging", () => {
    expect(TIMEOUT_MS).toBeGreaterThan(0);
  });
});

describe("the scanner refuses the shapes it cannot read", () => {
  it("stops at the next step instead of taking a later step's block", () => {
    // The step's own run became a one-liner, and a later step carries a block: searching the
    // whole file for the first `run: |` would execute that later step's body and report its
    // findings as the teardown's.
    const fixture = [
      "      - name: Service logs",
      "        if: always()",
      "        run: echo one-liner",
      "      - name: Later step",
      "        run: |",
      "          echo from the later step",
      "",
    ].join("\n");
    expect(() => extractRunBlock(fixture, "Service logs")).toThrow(/no "run: \|" block/);
  });

  it("reads a body indented deeper than run-plus-two rather than slicing it", () => {
    const fixture = [
      "      - name: Service logs",
      "        run: |",
      "            echo deeper",
      "            echo still deeper",
      "",
    ].join("\n");
    expect(extractRunBlock(fixture, "Service logs")).toBe("echo deeper\necho still deeper");
  });

  it("refuses a block whose indentation changes part way through", () => {
    const fixture = [
      "      - name: Service logs",
      "        run: |",
      "          echo first",
      "         echo dedented by one",
      "",
    ].join("\n");
    expect(() => extractRunBlock(fixture, "Service logs")).toThrow(/changes indentation/);
  });

  it("runs the block under bash -e, the way GitHub runs a run: step", () => {
    // A regression that adds an unguarded command in the middle exits 0 under a plain bash and
    // reds the job, which is the shape this check exists to catch. Driven through the same
    // runner the check uses, so this is the shell's behaviour rather than a string in the file.
    expect(runBlock("false\necho after").code).toBe(1);
    expect(runBlock("echo fine").code).toBe(0);
  });
});

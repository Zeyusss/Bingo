// The gates tool prints five labels and a cutter acts on them: PASS means a gate judged the tree and
// passed it, FAIL means it judged and refused, RUNTIME means it refused the Node it was given rather
// than the tree, SKIP means it was selected and could not run, and ALLOW means it failed and someone
// named that failure on the command line. Every case beside this file reads a workflow the tool chose
// for itself - this repo's `ci.yml` - so no case has ever made the tool print a FAIL or an ALLOW.
//
// A case cannot make this repository's own workflow fail on demand, which is why the tool takes
// `--workflow`: the fixture here supplies the workflow and the two throwaway scripts it runs, so each
// label is produced by something the case controls rather than by what this tree happens to contain.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOOL = join(__dirname, "../../tools/run-main-gates.mjs");

/** A tree with one workflow whose steps pass, fail, refuse the runtime, or cannot run here. */
const makeTree = (): string => {
  const root = mkdtempSync(join(tmpdir(), "gates-labels-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, "scripts/pass.mjs"), "console.log('the step did its work');\n");
  writeFileSync(join(root, "scripts/fail.mjs"), "console.error('the step refused the tree');\nprocess.exit(1);\n");
  // The Node floor's own sentence, which is what the tool reads a refusal off rather than a name.
  writeFileSync(
    join(root, "scripts/refuse.mjs"),
    "console.error('This repository targets Node 24.9.0, this box runs 22.0.0');\nprocess.exit(1);\n",
  );
  writeFileSync(join(root, "scripts/gated.mjs"), "console.log('ran although CI would not have');\n");
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - name: known pass",
      "        run: node scripts/pass.mjs",
      "      - name: known fail",
      "        run: node scripts/fail.mjs",
      "      - name: known refusal",
      "        run: node scripts/refuse.mjs",
      "      - name: gated on the unit suite",
      "        if: failure()",
      "        run: node scripts/gated.mjs",
    ].join("\n"),
  );
  return root;
};

const run = (root: string, extra: string[] = []): { status: number; out: string } => {
  try {
    const out = execFileSync("node", [TOOL, "--workflow", ".github/workflows/ci.yml", ...extra], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, out };
  } catch (error) {
    const e = error as { status: number; stdout?: string; stderr?: string };
    return { status: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

const line = (out: string, needle: string): string =>
  out.split("\n").find((entry) => entry.includes(needle)) ?? "";

/** The closing count, which is the only line that names the population and the outcomes together. */
const summary = (out: string): string => line(out, "selected from the workflow's main job");

describe("the gates tool's labels say what it did with each step", () => {
  let root: string;
  beforeEach(() => {
    root = makeTree();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("says it read a workflow that is not this repo's, before it prints any label", () => {
    const { out } = run(root, ["--list"]);
    const first = out.split("\n")[0];
    expect(first).toContain("instead of this repo's .github/workflows/ci.yml");
    expect(first).toContain(join(root, ".github/workflows/ci.yml"));
  });

  it("labels a passing step PASS and a failing step FAIL, and fails the run on the failure", () => {
    const { status, out } = run(root);
    expect(line(out, "known pass")).toMatch(/^PASS {2}known pass {2}\(\d+ms\)$/);
    expect(line(out, "known fail")).toMatch(/^FAIL {2}known fail {2}\(\d+ms\)$/);
    // A FAIL prints the command and the tail of what it said, because the label alone does not say
    // which line of the workflow refused.
    expect(out).toContain("node scripts/fail.mjs");
    expect(out).toContain("the step refused the tree");
    expect(status).toBe(1);
  });

  it("labels a step that refused the runtime RUNTIME, and does not count it as a failure", () => {
    const { out } = run(root, ["--allow", "known fail"]);
    const refusal = line(out, "known refusal");
    expect(refusal).toMatch(/^RUNTIME known refusal - it refused this runtime rather than judging the tree:$/);
    expect(out).toContain("This repository targets Node 24.9.0");
    // Refused and failed are different answers, so a run whose only trouble is a refusal is a pass.
    expect(summary(out)).toContain("1 refused the runtime");
    expect(summary(out)).toContain("0 failed");
  });

  it("labels a step it selected and could not run SKIP, with the condition that stopped it", () => {
    const { out } = run(root);
    expect(line(out, "gated on the unit suite")).toBe(
      "SKIP  gated on the unit suite - CI runs it only when failure()",
    );
    // The gated step's script would have printed, so its silence is the SKIP rather than the script.
    expect(out).not.toContain("ran although CI would not have");
  });

  it("labels a named failure ALLOW, keeps the count, and turns the run green", () => {
    const named = run(root, ["--allow", "known fail"]);
    expect(line(named.out, "known fail")).toMatch(/^ALLOW known fail {2}\(\d+ms\) - named on the command line$/);
    expect(named.status).toBe(0);
    expect(summary(named.out)).toContain("0 failed, 1 allowed by name");
    // The same workflow without the name is red, so the green above is the name and not the tree.
    expect(run(root).status).toBe(1);
  });

  it("counts every selected step in its summary, whatever label each one got", () => {
    const { out } = run(root);
    // Four steps run `node scripts/...`; one `uses:` step is outside the population and is named.
    expect(summary(out)).toContain("4 selected from the workflow's main job, 3 run, 1 failed");
    expect(out).toContain("1 of the main job's 5 steps were NOT selected");
    expect(out).toContain("not selected  step 1  actions/checkout@v4 - a marketplace action");
  });
});

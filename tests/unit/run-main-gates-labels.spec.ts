// The gates tool prints six labels and a cutter acts on them: PASS means a gate judged the tree and
// passed it, FAIL means it judged and refused, RUNTIME means it refused the Node it was given rather
// than the tree, ENV means it refused the box rather than the tree, SKIP means it was selected and
// could not run, and ALLOW means it failed and someone named that failure on the command line. A PASS carries a sixth state on the same line where it
// applies - a step that ran under ALLOW_UNSUPPORTED_NODE overrode the runtime, so its green is not a
// judgement on the Node CI uses, and the summary counts it beside the refusals. Every case beside this file reads a workflow the tool chose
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

/** A tree whose main job runs the suite the way this repository does, plus one step with no parser. */
const makeSuiteTree = (withMute = false): string => {
  const root = mkdtempSync(join(tmpdir(), "gates-suite-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "probe", private: true, scripts: { "test:unit": "node scripts/jestish.mjs" } }, null, 2),
  );
  // jest's own shape: a FAIL line, a case block, then the counts. The twelve-line tail alone printed
  // only the counts, which is how a run came back "1 failed of 101" with no case name in it.
  writeFileSync(
    join(root, "scripts/jestish.mjs"),
    [
      "console.log('FAIL tests/unit/source-pin-admin-sellers.spec.ts');",
      "console.log('  \u25cf source pins: the admin sellers controller reads the value it prints');",
      "console.log('');",
      "console.log('    expect(received).toContain(expected)');",
      "console.log('');",
      "console.log('Test Suites: 1 failed, 12 passed, 13 total');",
      "console.log('Tests:       1 failed, 100 passed, 101 total');",
      "process.exit(1);",
    ].join("\n"),
  );
  writeFileSync(join(root, "scripts/mute.mjs"), "console.error('the step refused the tree');\nprocess.exit(1);\n");
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - name: Unit suite",
      "        run: |",
      "          mkdir -p /tmp/ci-logs",
      "          set -o pipefail",
      "          npm run test:unit 2>&1 | tee /tmp/ci-logs/unit.log",
      ...(withMute
        ? ["      - name: a step with no case parser", "        run: node scripts/mute.mjs"]
        : []),
    ].join("\n"),
  );
  return root;
};

/** A tree whose main job has one ordinary step and one that ran under the runtime escape. */
const makeOverrideTree = (): string => {
  const root = mkdtempSync(join(tmpdir(), "gates-override-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, "scripts/pass.mjs"), "console.log('the step did its work');\n");
  // The guard's own sentence, on stdout the way scripts/check-node-version.js prints it: the tool
  // reads the override off the step's output rather than being told about it a second time.
  writeFileSync(
    join(root, "scripts/overrode.mjs"),
    [
      "console.log('');",
      "console.log('::warning::ALLOW_UNSUPPORTED_NODE overrode the runtime: the unit suite is running on Node 22.24.0 and this repository targets Node 24; the variable says why: no nvm on this box. This run is not evidence about the pinned runtime.');",
      "console.log('the suite ran');",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - name: known pass",
      "        run: node scripts/pass.mjs",
      "      - name: overrode the runtime",
      "        run: node scripts/overrode.mjs",
    ].join("\n"),
  );
  return root;
};

/** A tree whose only step ran under the runtime escape and then refused the tree. */
const makeOverrideFailTree = (): string => {
  const root = mkdtempSync(join(tmpdir(), "gates-override-fail-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(root, "scripts/overrode-and-failed.mjs"),
    [
      "console.log('::warning::ALLOW_UNSUPPORTED_NODE overrode the runtime: the unit suite is running on Node 22.24.0 and this repository targets Node 24; the variable says why: no nvm on this box. This run is not evidence about the pinned runtime.');",
      // Twenty lines after it, so the sentence is outside the twelve-line tail the FAIL branch prints
      // for a step with no case parser. Without that, the tail carries the sentence and the assertion
      // passes whether the tool prints it as the reason or not - measured, that is how the first draft
      // of this case survived a mutation.
      "for (let i = 1; i <= 20; i += 1) console.log(`line ${i} of the step's own output`);",
      "console.error('the step refused the tree');",
      "process.exit(1);",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - name: overrode and failed",
      "        run: node scripts/overrode-and-failed.mjs",
    ].join("\n"),
  );
  return root;
};

/** A tree with one failing step whose command mentions jest without being a suite run. */
const makeJestWordTree = (): string => {
  const root = mkdtempSync(join(tmpdir(), "gates-jest-word-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, "scripts/jestish.mjs"), "console.error('the step refused the tree');\nprocess.exit(1);\n");
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - name: a step that mentions jest",
      "        run: node scripts/jestish.mjs --note /tmp/jest.log",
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

  it("does not let a step that overrode the runtime read as an ordinary pass", () => {
    const overridden = makeOverrideTree();
    try {
      const { status, out } = run(overridden);
      // It passed, so the run is green - and the line that says so is not the ordinary one, because
      // the warning that explains it goes to the step's own output, which the tool prints only on a
      // failure. A reader of the PASS line alone would otherwise read a judgement on the pinned Node.
      expect(status).toBe(0);
      const pass = line(out, "overrode the runtime");
      expect(pass.startsWith("PASS  overrode the runtime")).toBe(true);
      expect(pass).toContain("ALLOW_UNSUPPORTED_NODE");
      expect(pass).toContain("Node 22.24.0");
      expect(pass).toContain("Node 24");
      // The workflow-command prefix is for the runner, not for the person reading the summary.
      expect(pass).not.toContain("::warning::");
      // The summary carries it as its own state, and it is never the refusal it stands in for: this
      // run's only trouble is the override, so it says nothing about refusing.
      expect(summary(out)).toContain("1 overrode the runtime");
      expect(summary(out)).not.toContain("refused the runtime");
      // And the ordinary PASS in the same run stays plain, so the suffix means something.
      expect(line(out, "known pass")).toMatch(/^PASS {2}known pass {2}\(\d+ms\)$/);
    } finally {
      rmSync(overridden, { recursive: true, force: true });
    }
  });

  it("prints the override sentence under a FAIL too, because a red under the escape was not judged on the pinned Node", () => {
    // The reviewer's gap: the PASS line and the summary were pinned, the failure arm was not. A step
    // that fails while the escape is set is a red about the tree on a runtime CI does not use, and the
    // reader of that red needs the same sentence as the reader of the green - otherwise the only place
    // it appears is the step's own output, which this tool prints as a tail rather than as the reason.
    const overridden = makeOverrideFailTree();
    try {
      const { status, out } = run(overridden);
      expect(status).toBe(1);
      const lines = out.split("\n");
      const failed = lines.find((entry) => entry.includes("FAIL  overrode and failed")) ?? "";
      expect(failed.startsWith("FAIL  overrode and failed")).toBe(true);
      // The sentence has to come from this step's own print, so the tree has one step and no other
      // line could supply it: an assertion that only asks whether the output contains it is satisfied
      // by a passing step beside it, which is how the first draft of this case passed a mutation.
      const at = lines.findIndex((entry) => entry.includes("ALLOW_UNSUPPORTED_NODE overrode the runtime"));
      expect(at).toBeGreaterThan(lines.indexOf(failed));
      expect(lines[at]).toContain("Node 22.24.0");
      // The state counts the step, and the step is still a failure: overriding the runtime says the
      // green was not judged on the pinned Node, not that the red is anything but a red.
      expect(summary(out)).toContain("1 overrode the runtime");
      expect(summary(out)).toContain("1 failed");
    } finally {
      rmSync(overridden, { recursive: true, force: true });
    }
  });

  it("prints the override sentence once on a failure, even when the tail reaches it", () => {
    // The skip in the FAIL branch compares the tail's line to the sentence it has already printed, and
    // the first version compared a stripped sentence to an unstripped line: it never matched, so a
    // failure whose tail reached the sentence printed it twice - once as the reason, once as output.
    // This tree is one step printing the sentence and one line, so the tail always reaches it, and the
    // count is the whole assertion.
    const root = mkdtempSync(join(tmpdir(), "gates-override-dupe-"));
    mkdirSync(join(root, "scripts"), { recursive: true });
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(root, "scripts/short-fail.mjs"),
      [
        "console.log('::warning::ALLOW_UNSUPPORTED_NODE overrode the runtime: the unit suite is running on Node 22.24.0 and this repository targets Node 24; the variable says why: no nvm on this box. This run is not evidence about the pinned runtime.');",
        'console.log("one line of the step\'s own output");',
        "process.exit(1);",
      ].join("\n"),
    );
    writeFileSync(
      join(root, ".github/workflows/ci.yml"),
      ["jobs:", "  main:", "    steps:", "      - name: short failure", "        run: node scripts/short-fail.mjs"].join("\n"),
    );
    try {
      const { out } = run(root);
      const occurrences = out.split("\n").filter((entry) => entry.includes("ALLOW_UNSUPPORTED_NODE overrode the runtime")).length;
      expect(occurrences).toBe(1);
      // And it is the reason, printed above the tail rather than only surviving inside it.
      const lines = out.split("\n");
      const at = lines.findIndex((entry) => entry.includes("ALLOW_UNSUPPORTED_NODE overrode the runtime"));
      expect(lines[at].startsWith("    ")).toBe(true);
      expect(at).toBeGreaterThan(lines.findIndex((entry) => entry.startsWith("FAIL  short failure")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prints the override sentence on an allowed step too, because the summary counts it", () => {
    // The reachable arm: a documented flag on the step most likely to carry the escape. The count is
    // taken before the branch, so a branch that does not print the sentence adds to a number nobody
    // has been shown - which is the defect this whole cut exists to remove, one level up.
    const overridden = makeOverrideFailTree();
    try {
      const { status, out } = run(overridden, ["--allow", "overrode and failed"]);
      expect(status).toBe(0);
      expect(line(out, "ALLOW overrode and failed")).toMatch(/^ALLOW overrode and failed {2}\(\d+ms\) - named on the command line$/);
      expect(out).toContain("ALLOW_UNSUPPORTED_NODE overrode the runtime");
      expect(out).toContain("Node 22.24.0");
      expect(summary(out)).toContain("1 allowed by name, 1 overrode the runtime");
    } finally {
      rmSync(overridden, { recursive: true, force: true });
    }
  });

  it("prints the override sentence on a step that refused the runtime, which also counts it", () => {
    // Both facts at once: the step was overridden and then refused the runtime. RUNTIME is the label
    // and the refusal sentence is the reason; the override sentence is the other half of why the run
    // says nothing about the pinned Node, so it is printed rather than only counted.
    const overridden = makeOverrideFailTree();
    try {
      const refusal = [
        "console.log('::warning::ALLOW_UNSUPPORTED_NODE overrode the runtime: the unit suite is running on Node 22.24.0 and this repository targets Node 24; the variable says why: no nvm on this box. This run is not evidence about the pinned runtime.');",
        "console.error('This repository targets Node 24.9.0, this box runs 22.0.0');",
        "process.exit(1);",
      ].join("\n");
      writeFileSync(join(overridden, "scripts/overrode-and-failed.mjs"), refusal);
      const { out } = run(overridden);
      expect(line(out, "RUNTIME overrode and failed")).toMatch(/^RUNTIME overrode and failed - it refused this runtime rather than judging the tree:$/);
      expect(out).toContain("This repository targets Node 24.9.0");
      expect(out).toContain("ALLOW_UNSUPPORTED_NODE overrode the runtime");
      expect(summary(out)).toContain("1 refused the runtime, 1 overrode the runtime");
    } finally {
      rmSync(overridden, { recursive: true, force: true });
    }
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

// The suite step is the one whose output the case formatter exists for, and until this cut neither
// half reached it: the population dropped the step for carrying no `node scripts/` line, and a step
// that was selected but several lines of shell would have been SKIPped. Both halves are driven here
// on a fixture tree, because this repository's own suite cannot be made to fail on demand.
describe("a suite step's failure names its case", () => {
  let root: string;
  beforeEach(() => {
    root = makeSuiteTree();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("prints the case the parser read, and not the fallback sentence", () => {
    const { status, out } = run(root);
    expect(status).toBe(1);
    expect(line(out, "FAIL  Unit suite")).not.toBe("");
    // By equality: a containment assertion would pass on the line plus whatever else was appended.
    expect(line(out, "CASE  ")).toBe(
      "    CASE  source pins: the admin sellers controller reads the value it prints",
    );
    // A case was named, so the step must not also get the sentence that says it could not be.
    expect(out).not.toContain("has no case parser");
  });

  it("says the step has no case parser when it has none, instead of printing a bare tail", () => {
    rmSync(root, { recursive: true, force: true });
    root = makeSuiteTree(true);
    const { out } = run(root);
    expect(out).toContain(
      "(this step has no case parser - it is not jest, the flows runner or the identity gate - so the last 12 lines follow)",
    );
  });
});

// The flavour was read off the word: any run block mentioning `jest` was treated as a jest run, so a
// step whose path or flag carried it got the suite's parser. This is the case that holds the rule to
// the command - the step below is not a suite run and must get the no-parser sentence, and the
// assertion on the other sentence is what reds if the word comes back.
describe("a step that mentions jest is not a jest run", () => {
  it("gets the no-parser sentence, not the suite's parser", () => {
    const root = makeJestWordTree();
    try {
      const { out } = run(root);
      expect(out).toContain("(this step has no case parser");
      expect(out).not.toContain("(the jest parser named no failing case");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A tree whose only failing step is the box: its suites need a binary this box does not have. */
const makeEnvironmentOnlyTree = (): string => {
  const root = mkdtempSync(join(tmpdir(), "gates-env-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  // Two suites of the four that need a real Redis, failing the way they fail: the dependency's own
  // sentence, the spec path, and a jest summary that counts them as failures.
  writeFileSync(
    join(root, "scripts/unit.mjs"),
    [
      "console.log('FAIL tests/unit/limiter-redis-integration.spec.ts');",
      "console.log('  ● the limiter writes its key');",
      "  console.log('    No redis-server found: this spec runs the limiter\\'s Lua scripts against a real server. Install redis-server, or set REDIS_TEST_BIN to the binary.');",
      "console.log('FAIL tests/unit/chat-bus-presence.spec.ts');",
      "  console.log('    No redis-server found: this spec needs a real Redis to show a frame crossing between two socket servers.');",
      "console.log('Test Suites: 2 failed, 192 passed, 194 total');",
      "process.exit(1);",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - name: Unit suite",
      "        run: node scripts/unit.mjs",
    ].join("\n"),
  );
  return root;
};

/** A tree where the box refuses one step and the tree refuses another: both have to be visible. */
const makeEnvironmentAndTreeTree = (): string => {
  const root = makeEnvironmentOnlyTree();
  writeFileSync(join(root, "scripts/plain.mjs"), "console.error('the step refused the tree');\nprocess.exit(1);\n");
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - name: Unit suite",
      "        run: node scripts/unit.mjs",
      "      - name: a step that refused the tree",
      "        run: node scripts/plain.mjs",
    ].join("\n"),
  );
  return root;
};

describe("a step that fails because the box lacks what CI installs is ENV, not FAIL", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("prints one line naming the binary and every path it blamed, and exits 3 when nothing else failed", () => {
    root = makeEnvironmentOnlyTree();
    const { status, out } = run(root);
    const env = out.split("\n").filter((entry) => entry.startsWith("ENV"));
    expect(env).toHaveLength(1);
    expect(env[0]).toContain("redis-server");
    // The reason a lane can act on: the remedy, not just the absence.
    // The need sits on the label line, so the one line a reader greps for carries it; the remedy
    // sits under it, which is what a lane can act on.
    expect(env[0]).toContain("needs redis-server");
    expect(line(out, "install redis-server")).toContain("REDIS_TEST_BIN");
    // Both suites named once, on the one line, rather than two red suite names a reader counts.
    expect(out).toContain("limiter-redis-integration.spec.ts");
    expect(out).toContain("chat-bus-presence.spec.ts");
    expect(out.split("\n").filter((entry) => entry.startsWith("FAIL"))).toHaveLength(0);
    expect(summary(out)).toContain("1 refused the environment");
    expect(status).toBe(3);
  });

  it("still exits 1 when a step failed on the tree beside it, and says both", () => {
    root = makeEnvironmentAndTreeTree();
    const { status, out } = run(root);
    expect(out.split("\n").filter((entry) => entry.startsWith("ENV"))).toHaveLength(1);
    expect(out.split("\n").filter((entry) => entry.startsWith("FAIL"))).toHaveLength(1);
    expect(summary(out)).toContain("1 failed");
    expect(summary(out)).toContain("1 refused the environment");
    expect(status).toBe(1);
  });
});

/** A tree whose first step exports a variable through $GITHUB_ENV and whose second one needs it. */
const makeEnvCarryingTree = (): string => {
  const root = mkdtempSync(join(tmpdir(), "gates-envcarry-"));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  // Exactly what `scripts/ensure-redis.mjs` does for CI, and the reason this matters: the step that
  // installs what a later step needs is a step, and its variable is how the later one finds it.
  writeFileSync(
    join(root, "scripts/provide.mjs"),
    [
      "import { appendFileSync } from 'node:fs';",
      "appendFileSync(process.env.GITHUB_ENV, 'REDIS_TEST_BIN=/tmp/redis-7.2.5/src/redis-server\\n');",
      "console.log('installed');",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "scripts/needs.mjs"),
    [
      "if (!process.env.REDIS_TEST_BIN) {",
      "  console.error('the step needed REDIS_TEST_BIN and the run did not carry it');",
      "  process.exit(1);",
      "}",
      "console.log(`used ${process.env.REDIS_TEST_BIN}`);",
    ].join("\n"),
  );
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    [
      "jobs:",
      "  main:",
      "    steps:",
      "      - name: install what the next step needs",
      "        run: node scripts/provide.mjs",
      "      - name: use it",
      "        run: node scripts/needs.mjs",
    ].join("\n"),
  );
  return root;
};

describe("a step's $GITHUB_ENV reaches the steps after it, the way CI carries it", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("carries the variable forward and says so", () => {
    root = makeEnvCarryingTree();
    const { status, out } = run(root);
    // The second step fails if it does not inherit the variable, so this is the assertion that
    // matters; the ENVSET line is what a reader sees when a run looks different from CI's.
    expect(status).toBe(0);
    expect(out).toContain("PASS  use it");
    expect(line(out, "ENVSET")).toContain("REDIS_TEST_BIN=/tmp/redis-7.2.5/src/redis-server");
  });
});

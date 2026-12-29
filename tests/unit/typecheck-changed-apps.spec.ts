// The app type-check is only worth its place in the routine if the set it picks and the
// comparison it makes are both things it cannot lose quietly.
//
// The first three cases are the chosen set, and each is a way a plausible implementation
// reports a green over the wrong thing: a path filter that keeps only the first match
// would check one app of two; a filter that maps a package to nothing would report
// "nothing to check" for a real change; and a set that is never printed is exactly the
// defect this file exists for, because a green that does not name what it measured reads
// as a green over everything. The fourth is the comparison: a new error in a changed file
// has to be a finding while an error in the same project's untouched files is not, which
// is the difference between "25 errors" and "the twenty-sixth".
//
// The fifth is the refusal: a changed path under apps/ that no project covers exits 2,
// because an unmapped path is a gap in the script rather than a clean project.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const scriptSource = readFileSync(join(__dirname, "../../scripts/typecheck-changed-apps.js"), "utf8");

const {
  absence,
  writeEvidence,
  needsFullComparison,
  fullSpecsComparison,
  childHeapFlags,
  compile,
  scopeExit,
  nothingToCheck,
  SPECS_CONFIG,
  CannotRun: CannotRunFromModule,
  reExportedByIndex,
  projectsFor,
  describeSet,
  verdict,
  verdictLine,
  plan,
  coverageProblem,
  CannotRun,
} = require("../../scripts/typecheck-changed-apps");

describe("the absence this step reports", () => {
  // The step's exit code is not visible in the merge view, so what it decided has to be a value a
  // required job can read. These three are the whole mapping: one reds and two are allowed, and a
  // green that names nothing is the defect this cut exists for.
  it("calls an empty selector a broken invocation, not a diff with nothing to check", () => {
    expect(absence([], new Set(), { filesGiven: true })).toBe("selector-empty");
  });

  // The mirror, and the reason this cut was refused twice: on a push to master the base is HEAD,
  // so the changed set is empty and the step must stay green. A red there is a gate reddening a
  // run nobody broke, which is how a gate gets turned off within a week.
  it("stays green on an empty diff it was not handed as a selector", () => {
    expect(absence([], new Set(), { filesGiven: false })).toBe("no-changed-path");
  });

  it("names a diff with nothing under apps/ or packages/ as having no claim over this step", () => {
    expect(absence(["docs/WORKFLOW.md"], new Set())).toBe("no-changed-path");
  });

  it("names a spec-only diff as compiled against no project, which is an answer and not a pass", () => {
    // The shape that landed four times tonight with the required `typecheck` check reporting
    // success: a spec changed, the changed-specs step compiled it, and no project owns what it
    // imports. The absence is real; the point is that it is now named rather than inferred.
    expect(absence(["tests/unit/a.spec.ts"], new Set(["tests/unit/a.spec.ts"]))).toBe("no-importing-project");
    expect(nothingToCheck(["tests/unit/a.spec.ts"], new Set(["tests/unit/a.spec.ts"]))).toBe(3);
  });

  it("names the harness trees it does not compile, and hands the helpers to the step that measures them", () => {
    // The browser and E2E suites run these; tsc never compiles them.
    expect(nothingToCheck(["tests/ui/click-flows.mjs"], new Set())).toBe(0);
    expect(nothingToCheck(["tests/e2e/seed.mjs"], new Set())).toBe(0);
    // A helper under tests/ is neither refused nor compiled here any more: this step names it and
    // hands it to `typecheck-changed-tests`, which compiles it and fails on an error in it. Refusing
    // it made the required `typecheck` check unreachable for a cut that touches one - `tests/helpers/`
    // holds fourteen files and up to 161 specs import one - which is a gate that cannot be satisfied
    // rather than a gate that refuses to lie. The scope step names the set and exits 0, because the
    // workflow reads 3 as "not applicable" and skips the step that would do the work.
    const logs: string[] = [];
    const write = jest.spyOn(console, "log").mockImplementation((line: unknown) => logs.push(String(line)));
    try {
      expect(nothingToCheck(["tests/helpers/money-screen.ts"], new Set(), { scopeOnly: true })).toBe(0);
    } finally {
      write.mockRestore();
    }
    expect(logs.join("\n")).toContain("will compile 1 changed file(s) under tests/");

    // And the step that owns it is named in this one's output, so a reader of a lone run knows where
    // the measurement went rather than reading a pointer as a pass.
    const handed: string[] = [];
    const write2 = jest.spyOn(console, "log").mockImplementation((line: unknown) => handed.push(String(line)));
    try {
      expect(nothingToCheck(["tests/helpers/money-screen.ts"], new Set())).toBe(0);
    } finally {
      write2.mockRestore();
    }
    expect(handed.join("\n")).toContain("measured by typecheck-changed-tests, not here");
  });

  it("does not claim the browser flows, which no jest project compiles", () => {
    // `tests/ui/click-flows.mjs` is a path under tests/ that the changed-specs check never selects,
    // so neither instrument was ever going to compile it. Reading every path under tests/ as a spec
    // made this arm refuse a diff that touched only the flows - the failure-block instrument among
    // them - so a required check was unreachable for the cuts that own them.
    expect(nothingToCheck(["tests/ui/click-flows.mjs"], new Set())).toBe(0);
  });

  it("hands a test file nothing compiled to the step that owns it, instead of refusing", () => {
    // The refusal used to live here: a changed file under tests/ that nothing compiled threw, because
    // neither this step nor the changed-specs one had looked at it. That compile is
    // `scripts/typecheck-changed-tests.js` now, and it is the step that fails when it measures none of
    // the files it was handed - so this step names the set and returns 0. The guarantee did not go
    // away, it moved one step over, and `typecheck-changed-tests.spec.ts` pins it there.
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(nothingToCheck(["tests/unit/a.spec.ts"], new Set())).toBe(0);
      expect(log.mock.calls.map((call) => String(call[0])).join("\n")).toContain("typecheck-changed-tests");
    } finally {
      log.mockRestore();
    }
  });
});

describe("what the step writes, and what the job reads back", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { readEvidence } = require("../../scripts/typecheck-apps-evidence");

  const written = (payload: any) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-evidence-"));
    const file = path.join(dir, "apps-scope.json");
    writeEvidence(file, payload);
    return { file, parsed: JSON.parse(fs.readFileSync(file, "utf8")) };
  };

  // The writer is driven, not the reason function: a case that pins `absence()` alone leaves the
  // file free to say `measured` over an empty selection, which the reader then accepts - the exact
  // green this cut exists to remove.
  it("writes the reason it decided, for each of the four", () => {
    for (const reason of ["measured", "no-changed-path", "no-importing-project", "selector-empty"]) {
      const { parsed } = written({ base: "origin/master", head: "abc123", apps: [], reason });
      expect(parsed).toEqual({ base: "origin/master", head: "abc123", apps: [], reason });
    }
  });

  it("names the projects it compiled when it measured something", () => {
    const { parsed } = written({ base: "origin/master", head: "abc123", apps: ["order-service"], reason: "measured" });
    expect(parsed.apps).toEqual(["order-service"]);
  });

  it("lets the reader through on the three allowed reasons and names what it saw", () => {
    for (const reason of ["measured", "no-changed-path", "no-importing-project"]) {
      const { file } = written({ base: "origin/master", head: "abc123", apps: [], reason });
      const answer = readEvidence(file);
      expect(answer.ok).toBe(true);
      expect(answer.line).toContain(reason);
    }
  });

  it("reds the reader on an empty selector, which is the green this cut removes", () => {
    const { file } = written({ base: "origin/master", head: "abc123", apps: [], reason: "selector-empty" });
    const answer = readEvidence(file);
    expect(answer.ok).toBe(false);
    expect(answer.line).toMatch(/empty selector is a broken invocation/);
  });

  // A missing file has four causes and the reader used to name one of them whatever had happened.
  // The case that matters is the skipped step: at dc2df94f the changed-specs check failed, nothing
  // after it ran by default, and the line said the scope step "wrote nothing" - a claim about a run
  // that never started. The workflow's own account of the step is what tells them apart.
  it("names the earlier failure, and not a step that wrote nothing, when the scope step never ran", () => {
    const answer = readEvidence("/nonexistent/apps-scope.json", {
      stepOutcome: "skipped",
      env: { CHANGED_SPECS_OUTCOME: "failure", CHANGED_TESTS_OUTCOME: "skipped", SCRIPTS_TYPECHECK_OUTCOME: "skipped" },
    });
    expect(answer.ok).toBe(false);
    expect(answer.line).toContain("never ran");
    expect(answer.line).toContain("the changed-specs check failed earlier in this job");
    // The sentence this cut removes: it asserts what the step did, and the step did not run.
    expect(answer.line).not.toMatch(/wrote nothing/);
  });

  it("still says an earlier step failed when it cannot name which one", () => {
    const answer = readEvidence("/nonexistent/apps-scope.json", { stepOutcome: "skipped", env: {} });
    expect(answer.line).toContain("an earlier step in this job failed");
    expect(answer.line).not.toMatch(/wrote nothing/);
  });

  it("says the step ran and failed when it did", () => {
    const answer = readEvidence("/nonexistent/apps-scope.json", { stepOutcome: "failure", env: {} });
    expect(answer.line).toContain("ran and failed before it wrote anything");
  });

  it("keeps the old sentence for the one case where it is true: the step ran and wrote nothing", () => {
    const answer = readEvidence("/nonexistent/apps-scope.json", { stepOutcome: "success", env: {} });
    expect(answer.line).toContain("reported success and wrote nothing");
  });

  it("makes no claim about the step when it is run by hand, without the workflow's account", () => {
    const answer = readEvidence("/nonexistent/apps-scope.json", { env: {} });
    expect(answer.ok).toBe(false);
    expect(answer.line).toContain("nothing here says what was measured");
    expect(answer.line).not.toMatch(/wrote nothing|never ran|failed/);
  });

  // The other half of the fix: the script can only say which cause it was if the workflow tells it.
  // A step that stops passing these outcomes goes back to guessing, silently, so the wiring is
  // pinned where it lives.
  it("is told the outcome of the scope step and of the steps before it", () => {
    const workflow = fs.readFileSync(path.resolve(__dirname, "../../.github/workflows/ci.yml"), "utf8");
    expect(workflow).toContain("APPS_SCOPE_OUTCOME: ${{ steps.apps-scope.outcome }}");
    expect(workflow).toContain("CHANGED_SPECS_OUTCOME: ${{ steps.changed-specs.outcome }}");
    expect(workflow).toContain("CHANGED_TESTS_OUTCOME: ${{ steps.changed-tests.outcome }}");
    expect(workflow).toContain("SCRIPTS_TYPECHECK_OUTCOME: ${{ steps.scripts-typecheck.outcome }}");
    // And the three ids exist, or the outcomes above resolve to nothing and the line loses its
    // ability to name a failure.
    expect(workflow).toContain("id: changed-specs");
    expect(workflow).toContain("id: changed-tests");
    expect(workflow).toContain("id: scripts-typecheck");
  });

  // The other call site, driven end to end: the branch a docs-only or spec-only diff takes. A
  // reason chosen there was unpinned, so a wrong one stayed green - the same gap as the `--files`
  // path, one branch over.
  it("writes no-changed-path from the real call site for a diff with nothing to compile", () => {
    const { spawnSync } = require("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-docs-only-"));
    const file = path.join(dir, "apps-scope.json");
    const run = spawnSync(
      process.execPath,
      ["scripts/typecheck-changed-apps.js", "--files", "docs/WORKFLOW.md", "--evidence-out", file],
      { cwd: path.resolve(__dirname, "../.."), encoding: "utf8" },
    );
    expect(run.status).toBe(0);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(parsed.reason).toBe("no-changed-path");
    expect(readEvidence(file).ok).toBe(true);
  });

  // The path this cut is about, run where it actually happens: a clean tree whose base is its own
  // HEAD, which is what a push to master is. An earlier head died here on a temporal-dead-zone
  // read and no case noticed, because every case ran against a dirty worktree where the set was
  // never empty. The mutation that proves it: put that read back and this case reds.
  it("writes no-changed-path and stays green on a real empty diff", () => {
    const { execFileSync, spawnSync } = require("node:child_process");
    const repo = path.resolve(__dirname, "../..");
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apps-empty-wt-"));
    try {
      execFileSync("git", ["worktree", "add", "--detach", wt, "HEAD"], { cwd: repo, stdio: "ignore" });
      const file = path.join(wt, "apps-scope.json");
      const run = spawnSync(
        process.execPath,
        [path.join(wt, "scripts/typecheck-changed-apps.js"), "--base", "HEAD", "--evidence-out", file],
        { cwd: wt, encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(parsed.reason).toBe("no-changed-path");
      expect(readEvidence(file).ok).toBe(true);
    } finally {
      try {
        execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: repo, stdio: "ignore" });
      } catch {
        /* the case's own assertion is what reports a failure */
      }
    }
  });

  it("writes selector-empty from the real call site, and the reader reds on what it wrote", () => {
    const { spawnSync } = require("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-call-site-"));
    const file = path.join(dir, "apps-scope.json");
    const run = spawnSync(
      process.execPath,
      ["scripts/typecheck-changed-apps.js", "--files", "", "--evidence-out", file],
      { cwd: path.resolve(__dirname, "../.."), encoding: "utf8" },
    );
    expect(run.status).not.toBe(0);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(parsed.reason).toBe("selector-empty");
    expect(readEvidence(file).ok).toBe(false);
  });

  it("reds the reader on a reason it does not know", () => {
    const { file } = written({ base: "origin/master", head: "abc123", apps: [], reason: "skipped" });
    expect(readEvidence(file).ok).toBe(false);
  });
});

describe("typecheck-changed-apps", () => {
  const projects = plan();

  it("never describes a run with an outside error as clean, because that reads as a pass", () => {
    // Row 2949: the outside count printed on its own line and "clean: ..." printed under it, so a
    // run holding an error it never compared described itself as a pass. The count stays out of the
    // exit code - that debt predates the branch - but it may not be absent from the verdict.
    const errors = [
      { file: "apps/admin-ui/src/app/dashboard/refunds/RefundsTable.tsx", code: "TS9999", message: "in the changed file" },
      { file: "apps/admin-ui/src/app/dashboard/elsewhere.tsx", code: "TS2339", message: "in a file this branch did not change" },
    ];
    const { added, outside } = verdict({ changed: ["apps/admin-ui/src/app/dashboard/refunds/RefundsTable.tsx"], errors });
    expect(added).toHaveLength(1);
    expect(outside).toBe(1);

    const printed = verdictLine({ projectCount: 1, outside });
    expect(printed).not.toContain("clean");
    expect(printed).toContain("no error in a changed file");
    expect(printed).toContain("1 error(s) in files this branch did not change were not compared");

    expect(verdictLine({ projectCount: 1, outside: 0 })).toContain("clean:");
  });

  it("picks the one app a change belongs to", () => {
    const chosen = projectsFor(["apps/admin-ui/src/utils/refund-queue.ts"], projects);
    expect(chosen.map((project: { config: string }) => project.config)).toEqual(["apps/admin-ui/tsconfig.json"]);
  });

  it("picks both apps when a change touches two, and names both in the printed set", () => {
    const chosen = projectsFor(
      ["apps/admin-ui/src/app/dashboard/refunds/RefundsTable.tsx", "apps/order-service/src/utils/case-decision.ts"],
      projects,
    );
    expect(chosen.map((project: { config: string }) => project.config)).toEqual([
      "apps/order-service/tsconfig.app.json",
      "apps/admin-ui/tsconfig.json",
    ]);
    const printed = describeSet(chosen);
    expect(printed).toContain("apps/order-service/tsconfig.app.json");
    expect(printed).toContain("apps/admin-ui/tsconfig.json");
    expect(printed).toContain("2 project(s)");
  });

  it("checks nothing for a change outside every app, and says so instead of printing a bare clean", () => {
    const chosen = projectsFor(["docs/WORKFLOW.md", "scripts/typecheck.js", "tests/unit/cart-one-price.spec.ts"], projects);
    expect(chosen).toEqual([]);
    expect(describeSet(chosen)).toContain("nothing to check");
  });

  it("fails a new error in a changed file and passes a pre-existing one in the same project", () => {
    const changed = ["apps/admin-ui/src/app/dashboard/refunds/RefundsTable.tsx"];
    const preExisting = parse("apps/admin-ui/src/utils/refund-queue.ts(54,3): error TS2300: Duplicate identifier 'createdAt'.");
    const introduced = parse("apps/admin-ui/src/app/dashboard/refunds/RefundsTable.tsx(140,3): error TS2300: Duplicate identifier 'createdAt'.");

    const untouched = verdict({ changed, errors: preExisting });
    expect(untouched.added).toEqual([]);
    expect(untouched.outside).toBe(1);

    const both = verdict({ changed, errors: [...preExisting, ...introduced] });
    expect(both.added).toEqual([{ file: changed[0], code: "TS2300", line: 140, message: "Duplicate identifier 'createdAt'." }]);
    expect(both.outside).toBe(1);
  });

  it("refuses a changed path under apps/ that no project covers rather than reporting it clean", () => {
    expect(() => projectsFor(["apps/nonexistent-service/src/index.ts"], projects)).toThrow(CannotRun);
  });

  it("keeps a package that has its own tsconfig but is not a CI step, instead of reporting nothing to check", () => {
    // The first version added the fallback project to the chosen set and then returned
    // `projects.filter(...)`, which cannot contain it: the branch that exists to check
    // packages/error-handler printed "nothing to check" and exited 0 on a real change.
    const chosen = projectsFor(["packages/error-handler/generic-messages.ts"], projects);
    expect(chosen.map((project: { config: string }) => project.config)).toContain("packages/error-handler/tsconfig.json");
    expect(describeSet(chosen)).not.toContain("nothing to check");
  });

  // The fallback is the one project whose config CI never names, so it is the one a solution file
  // could hide in: `tsc -p packages/error-handler` compiles nothing and exits 0, and before this
  // the script would have called that clean. Its selection had a case; its compilation had none.
  it("gives the fallback project a source path, so its compile can be told from a config that compiled nothing", () => {
    const chosen = projectsFor(["packages/error-handler/generic-messages.ts"], projects);
    const fallback = chosen.find((project: { config: string }) => project.config === "packages/error-handler/tsconfig.json");
    expect(fallback).toBeTruthy();
    expect(fallback.source).toBe("/packages/error-handler/");
  });

  it("refuses a project whose program held none of its own files, rather than reading it as clean", () => {
    const project = { kind: "service", name: "order-service", config: "apps/order-service/tsconfig.app.json", source: "/apps/order-service/src/" };
    // A solution file lists no project file at all - only the compiler's own libs and any
    // node_modules the config pulls in.
    const solutionListing = "/repo/node_modules/typescript/lib/lib.es2020.d.ts /repo/node_modules/typescript/lib/lib.dom.d.ts";
    expect(coverageProblem(project, solutionListing)).toContain("covered no files");
    expect(coverageProblem(project, "/repo/apps/order-service/src/index.ts")).toBeNull();
  });

  it("refuses a project that carries no source path at all, because then nothing can be asserted", () => {
    expect(coverageProblem({ kind: "package", name: "x", config: "packages/x/tsconfig.json" }, "/repo/packages/x/a.ts")).toContain(
      "carries no source path",
    );
  });

  it("chooses the consumers of a changed shared package, not only the package", () => {
    // Renaming an export in packages/utils reports nothing under the package's own
    // project and errors under the services that import it, so a gate that checks the
    // package alone checks the file rather than the change.
    const consumers = () => [
      { kind: "service", name: "seller-service", config: "apps/seller-service/tsconfig.app.json" },
      { kind: "ui-app", name: "admin-ui", config: "apps/admin-ui/tsconfig.json" },
    ];
    const chosen = projectsFor(["packages/utils/order-status.ts"], projects, { consumers });
    const configs = chosen.map((project: { config: string }) => project.config);
    expect(configs).toContain("packages/utils/tsconfig.browser.json");
    expect(configs).toContain("apps/seller-service/tsconfig.app.json");
    expect(configs).toContain("apps/admin-ui/tsconfig.json");
    expect(describeSet(chosen)).toContain("apps/seller-service/tsconfig.app.json");
  });

  it("chooses every project for a Prisma schema change, because the generated client is what all of them compile against", () => {
    const chosen = projectsFor(["prisma/schema.prisma"], projects);
    expect(chosen).toHaveLength(projects.length);
    expect(describeSet(chosen)).toContain(`${projects.length} project(s)`);
  });

  it("finds a module's consumers through the real scan, so a scan that returns nothing reds this case", () => {
    // The injected list in the case above cannot fail when the scan is disabled: with
    // `mentions` returning false everywhere, or `consumersOf` returning [], every case
    // stayed green and the gate printed "chosen 1 project(s)" on a real shared-package
    // change. This one goes through the scan, and the repo as it stands has apps that
    // name @packages/utils/order-status.
    const chosen = projectsFor(["packages/utils/order-status.ts"], projects);
    const configs = chosen.map((project: { config: string }) => project.config);
    expect(configs).toContain("packages/utils/tsconfig.browser.json");
    expect(configs.filter((config: string) => config.startsWith("apps/")).length).toBeGreaterThan(0);
    expect(describeSet(chosen)).toContain("consumers by import scan");
  });

  it("narrows to the module when the changed file is importable, and says which set it printed", () => {
    const narrowed = projectsFor(["packages/utils/order-status.ts"], projects);
    const whole = projectsFor(["packages/utils/package.json"], projects);
    expect(narrowed.length).toBeLessThan(whole.length);
    expect(describeSet(narrowed)).toContain("(consumers by import scan)");
  });

  it("falls back to the package scan for a module the package re-exports through its index", () => {
    // packages/error-handler/generic-messages.ts is named directly by nobody: the
    // services import the package and its index re-exports the module at line 5. The
    // module-level needle dropped seven services for that file, so the rule is the
    // reason rather than the mechanism - a module a consumer names can be traced by the
    // needle, a module the package re-exports is reached through the package.
    const throughBarrel = projectsFor(["packages/error-handler/generic-messages.ts"], projects);
    const configs = throughBarrel.map((project: { config: string }) => project.config);
    expect(configs).toContain("packages/error-handler/tsconfig.json");
    expect(configs.filter((config: string) => config.startsWith("apps/")).length).toBeGreaterThan(5);
    // A module that is not re-exported still narrows, so the fallback did not undo it.
    const narrowed = projectsFor(["packages/utils/order-status.ts"], projects);
    expect(narrowed.length).toBeLessThan(throughBarrel.length);
  });

  it("reads both re-export spellings, including the .js specifier no index uses yet", () => {
    // The reviewer flagged this as a latent gap rather than a live one: a `from "./x.js"`
    // re-export does not match the plain form, so the module narrows again and the set
    // silently loses the services it should have chosen - the failure shape of every gate
    // failure today. The reader is injected because there is no .js re-export in the tree
    // to point at, and a branch with no example is a branch nothing tests.
    expect(reExportedByIndex("packages/x", "y", () => 'export * from "./y";')).toBe(true);
    expect(reExportedByIndex("packages/x", "y", () => 'export { a } from "./y.js";')).toBe(true);
    expect(reExportedByIndex("packages/x", "y", () => 'export * from "./z";')).toBe(false);
    expect(reExportedByIndex("packages/x", "y", () => null)).toBe(false);
    // And the real package still resolves through its own index, both ways it is written.
    const throughBarrel = projectsFor(["packages/error-handler/generic-messages.ts"], projects);
    expect(throughBarrel.map((project: { config: string }) => project.config)).toContain("packages/error-handler/tsconfig.json");
    expect(throughBarrel.filter((project: { config: string }) => project.config.startsWith("apps/")).length).toBeGreaterThan(5);
  });
});

// tsc's own line format, because the parse is part of what is being tested: the regex
// reads `file(line,col): error TSxxxx: message` and nothing else.
function parse(...lines: string[]) {
  const { parseErrors } = require("../../scripts/typecheck-specs");
  return parseErrors(lines.join("\n"));
}

// The file that defines the measurement, measured.
//
// `tests/tsconfig.specs.json` decides how every spec in the tree resolves, and until this arm a diff
// that changed it failed with CANNOT RUN - a changed file under tests/ in nobody's evidence. That is
// a refusal, not a measurement: the instrument could be edited with nothing measuring the edit, and
// the step that would have caught every other kind of blind spot was the one that could not look at
// itself. These cases pin the arm in both directions, because a config change that quietly stopped
// the refusal without running anything would read exactly like a pass.
describe("a diff that changes the specs config", () => {
  it("asks for the full comparison, and a spec-only diff does not", () => {
    expect(needsFullComparison(["tests/tsconfig.specs.json"])).toBe(true);
    expect(needsFullComparison(["tests/unit/something.spec.ts"])).toBe(false);
    expect(SPECS_CONFIG).toBe("tests/tsconfig.specs.json");
  });

  it("counts the config as measured only when the comparison ran", () => {
    // Measured: the config is not an unaccounted file, so a config-only diff is a pass with nothing
    // for the slices to check.
    expect(nothingToCheck([SPECS_CONFIG], new Set(), { configMeasured: true })).toBe(0);

    // Not measured: the same diff is the shape the refusal was written for, and it must still throw
    // rather than pass quietly. This is the assertion that reds if the arm is deleted.
    expect(() => nothingToCheck([SPECS_CONFIG], new Set())).toThrow(CannotRunFromModule);
  });

  it("runs the whole-tree comparison through node with the heap cap the config documents", () => {
    const calls: any[] = [];
    const code = fullSpecsComparison((...args: any[]) => {
      calls.push(args);
      return { status: 0 };
    });

    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    const [command, argv] = calls[0];
    expect(command).toBe(process.execPath);
    expect(argv).toContain("--max-old-space-size=2048");
    expect(argv).toContain("scripts/typecheck-specs.js");
  });

  it("gives the whole-tree child the step's own heap cap, not a number of its own", () => {
    // The step's cap was raised and the child kept 2048: the number that was being killed reached
    // nothing, which is a config entry dropped by an override one process down. The step's flag is
    // the child's flag, and the floor is the number the docs measure on a 2 GB box.
    expect(childHeapFlags(["--max-old-space-size=6144"])).toEqual(["--max-old-space-size=6144"]);
    expect(childHeapFlags([])).toEqual(["--max-old-space-size=2048"]);
    expect(childHeapFlags(["--inspect", "--max-old-space-size=6144", "--enable-source-maps"])).toEqual(["--max-old-space-size=6144"]);
    // And the spawn uses it: a helper the child never receives would be a comment with a function
    // around it.
    const calls: any[] = [];
    fullSpecsComparison((...args: any[]) => {
      calls.push(args);
      return { status: 0 };
    });
    expect(calls[0][1]).toEqual([...childHeapFlags(), "scripts/typecheck-specs.js"]);
    // Behaviour alone cannot separate inheritance from a second hardcoded 2048, because on a runner
    // with no heap flag the two arrays are equal. So the wiring is pinned as text as well.
    expect(scriptSource).toContain('[...childHeapFlags(), "scripts/typecheck-specs.js"]');
  });

  it("gives each project's compiler the argv the wrapper was started with, not a cap of its own", () => {
    // The property is the argv `compile` hands the spawn. Asserting the source instead would be a
    // case a body defeats by keeping the text and hardcoding the number one line later - which is
    // the defect this replaced. The wrapper's own heap flag is stood in for, because the point is
    // that the child inherits it: on a worker started without one, inheritance and a hardcoded
    // 2048 are the same array and the case could not tell them apart.
    const execArgv = process.execArgv;
    (process as any).execArgv = ["--max-old-space-size=6144", "--enable-source-maps"];
    try {
      const calls: any[] = [];
      const out = compile("apps/order-service/tsconfig.app.json", (...args: any[]) => {
        calls.push(args);
        return { status: 0, stdout: "", stderr: "" };
      });

      expect(out).toEqual({ errors: [], listed: "" });
      expect(calls).toHaveLength(1);
      const [command, argv] = calls[0];
      expect(command).toBe(process.execPath);
      // The step's flag, not a number of the script's own.
      expect(argv.filter((arg: string) => arg.startsWith("--max-old-space-size="))).toEqual(["--max-old-space-size=6144"]);
      expect(argv).toContain("--noEmit");
      expect(argv).toContain("--listFiles");
    } finally {
      (process as any).execArgv = execArgv;
    }
  });

  it("names the heap the killed compile was run with, not a number of the script's own", () => {
    // The property is the sentence a reader gets when a compile is killed: it must name the value
    // the process was actually run with. Asserting the string "2048" as wrong everywhere would be
    // wrong itself - a step started with no flag runs at the 2048 floor, and 2048 is then the
    // truthful thing to say. So each arm asserts equality to the effective value the spawn got.
    const execArgv = process.execArgv;
    const killed = () => ({ status: null, stdout: "", stderr: "" });
    try {
      (process as any).execArgv = ["--max-old-space-size=6144"];
      const calls: any[] = [];
      let thrown = "";
      try {
        compile("apps/order-service/tsconfig.app.json", (...args: any[]) => {
          calls.push(args);
          return killed();
        });
      } catch (error: any) {
        thrown = String(error?.message ?? error);
      }
      const [, argv] = calls[0];
      const heapArgv = argv.filter((arg: string) => arg.startsWith("--max-old-space-size="));
      expect(heapArgv).toEqual(["--max-old-space-size=6144"]);
      expect(thrown).toContain(`Run it alone, with ${heapArgv.join(" ")}`);
      expect(thrown).not.toContain("--max-old-space-size=2048");

      (process as any).execArgv = ["--enable-source-maps"];
      let thrownNoFlag = "";
      try {
        compile("apps/order-service/tsconfig.app.json", killed);
      } catch (error: any) {
        thrownNoFlag = String(error?.message ?? error);
      }
      expect(thrownNoFlag).toContain("Run it alone, with --max-old-space-size=2048");
    } finally {
      (process as any).execArgv = execArgv;
    }
  });

  it("carries a killed whole-tree comparison out of the scope run instead of reporting 0", () => {
    // The scope run measured the whole tree and then returned 0, so the one step that had just
    // printed NO RESULT went green over it. A comparison that did not run is still a pass.
    expect(scopeExit(null)).toBe(0);
    expect(scopeExit(0)).toBe(0);
    expect(scopeExit(1)).toBe(1);
    expect(scopeExit(2)).toBe(2);
    // The helper is only worth its case if the scope run calls it: `return 0` beside a correct
    // `scopeExit` is the defect with a green unit case sitting on top of it.
    expect(scriptSource).toContain("if (scopeOnly) return scopeExit(configCode);");
  });

  it("carries the comparison's own failure out, and does not turn a killed run into a pass", () => {
    // A non-zero status from the child is the answer: 1 for baseline drift, 2 for a run that could
    // not be read. Neither may become 0 on the way through this wrapper.
    expect(fullSpecsComparison(() => ({ status: 1 }))).toBe(1);
    expect(fullSpecsComparison(() => ({ status: 2 }))).toBe(2);
    expect(fullSpecsComparison(() => ({ error: new Error("no node") }))).toBe(2);
    expect(fullSpecsComparison(() => ({ status: null }))).toBe(2);
  });
});

// The master alert has to fire for every gating suite whose run on master did
// not finish, and it has to run at all in order to fire. On 2026-12-09 it did
// neither for the browser suite: it named only "E2E flows", and every one of its
// own runs for two days was `skipped`, so nothing reported four master commits
// (a8f4757c, 3fdab10a, 64b788d0, 23f5f8af) whose UI browser checks run was
// cancelled with no completed run behind it.
//
// The decision lives in scripts/master-flows-alert.js so this spec can drive it.
// The workflow file is read here for the two things the module cannot show: that
// both suite names are in its trigger list, and that its job condition cannot
// suppress a run that finished badly. What this spec cannot show is that GitHub
// evaluates the condition - only a real run does that - so it asserts on the
// condition's clauses instead.
const {
  SUITES,
  WATCHED_WORKFLOWS,
  decisionFor,
  titleFor,
  bodyFor,
  dispatchProblem,
} = require("../../scripts/master-flows-alert.js");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const alertWorkflow = read(".github/workflows/master-flows-alert.yml");
const uiWorkflow = read(".github/workflows/ui-e2e.yml");
const e2eWorkflow = read(".github/workflows/e2e.yml");

type Run = {
  name: string;
  head_sha: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string;
  html_url: string;
  run_attempt: number;
};

// The real cancelled browser run for 23f5f8af, as the API returns it.
const uiCancelled: Run = {
  name: "UI browser checks",
  head_sha: "23f5f8af1c0e4d3f7a2b6c5d8e9f0a1b2c3d4e5f",
  head_branch: "master",
  event: "push",
  status: "completed",
  conclusion: "cancelled",
  html_url: "https://github.com/Zeyusss/Bingo/actions/runs/48240843025",
  run_attempt: 1,
};

const run = (over: Partial<Run> = {}): Run => ({ ...uiCancelled, ...over });

const triggerList = (() => {
  const match = /workflows:\s*\[([^\]]*)\]/.exec(alertWorkflow);
  return match
    ? match[1]
        .split(",")
        .map((name) => name.trim().replace(/^"|"$/g, ""))
        .filter(Boolean)
    : [];
})();

const jobCondition = (() => {
  const match = /^ {4}if: >-\n([\s\S]*?)\n {4}runs-on:/m.exec(alertWorkflow);
  return match ? match[1].replace(/\s+/g, " ").trim() : "";
})();

const groupLine = (text: string) => (/(?:^|\n)\s*group: (.+)/.exec(text) || [])[1] || "";

const jobIdsIn = (file: string) => {
  const text = read(`.github/workflows/${file}`);
  const jobs = /\njobs:\n([\s\S]*)$/.exec(text);
  return jobs ? [...jobs[1].matchAll(/^ {2}([A-Za-z0-9_-]+):/gm)].map((m) => m[1]) : [];
};

describe("the alert fires for a cancelled run of either gating suite", () => {
  it("alerts when the browser suite is cancelled on a master push", () => {
    const decision = decisionFor(uiCancelled);
    expect(decision.alert).toBe(true);
    expect(decision.reason).toContain("UI browser checks");
    expect(decision.reason).toContain("cancelled");
    expect(decision.reason).toContain("23f5f8af");
  });

  it("still alerts when the E2E suite is cancelled on a master push", () => {
    const decision = decisionFor(run({ name: "E2E flows" }));
    expect(decision.alert).toBe(true);
    expect(decision.reason).toContain("E2E flows");
  });

  it("alerts for a failure and a timeout, not only a cancellation", () => {
    for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
      expect(decisionFor(run({ conclusion })).alert).toBe(true);
    }
  });
});

describe("the alert stays quiet for everything that is not an unfinished master push", () => {
  it("stays quiet for a successful run and says so", () => {
    const decision = decisionFor(run({ conclusion: "success" }));
    expect(decision.alert).toBe(false);
    expect(decision.reason).toContain("succeeded");
  });

  it("stays quiet for a pull request run", () => {
    expect(decisionFor(run({ head_branch: "row-textarea-grow" })).alert).toBe(false);
    expect(decisionFor(run({ event: "pull_request" })).alert).toBe(false);
  });

  it("stays quiet for a suite this watcher does not cover", () => {
    const decision = decisionFor(run({ name: "CodeQL" }));
    expect(decision.alert).toBe(false);
    expect(decision.reason).toContain("not one of the watched suites");
  });

  it("stays quiet for a run that has not completed", () => {
    expect(decisionFor(run({ status: "in_progress" })).alert).toBe(false);
  });
});

describe("an alert names the suite it is about", () => {
  it("gives the two suites different titles on the same commit", () => {
    const ui = titleFor(uiCancelled);
    const e2e = titleFor(run({ name: "E2E flows" }));
    expect(ui).toBe("master UI browser checks cancelled on 23f5f8af");
    expect(e2e).toBe("master E2E flows cancelled on 23f5f8af");
    expect(ui).not.toBe(e2e);
  });

  it("says what that suite proves and not what the other one proves", () => {
    const ui = bodyFor(uiCancelled);
    const e2e = bodyFor(run({ name: "E2E flows" }));
    expect(ui).toContain("browser click flows over the user, seller and admin UIs");
    expect(ui).not.toContain("paid order");
    expect(e2e).toContain("paid order, its cancellation and the refund");
    expect(e2e).not.toContain("browser click flows");
  });

  it("carries the run, the branch and the commit a reader needs to re-run it", () => {
    const body = bodyFor(uiCancelled);
    expect(body).toContain(uiCancelled.html_url);
    expect(body).toContain("branch `master`");
    expect(body).toContain(uiCancelled.head_sha);
  });

  it("marks a dispatched alert as a test, so it cannot be read as a real one", () => {
    expect(bodyFor(uiCancelled, { manual: true })).toContain("came from a manual dispatch");
    expect(bodyFor(uiCancelled)).not.toContain("came from a manual dispatch");
  });

  it("has a sentence for every watched suite, so neither can fall back to silence", () => {
    for (const name of WATCHED_WORKFLOWS) {
      expect(typeof SUITES[name].proves).toBe("string");
      expect(SUITES[name].proves.length).toBeGreaterThan(0);
    }
  });
});

describe("a manual dispatch cannot invent an alert", () => {
  const input = (conclusion: string) => ({ conclusion });

  it("accepts a real cancelled browser run on master", () => {
    expect(dispatchProblem(uiCancelled, input("cancelled"))).toBeNull();
  });

  it("refuses a run that passed", () => {
    const problem = dispatchProblem(run({ conclusion: "success" }), input("success"));
    expect(problem).toContain("only for a completed run that is not a success");
  });

  it("refuses a conclusion other than the run's own", () => {
    expect(dispatchProblem(uiCancelled, input("failure"))).toContain('concluded "cancelled"');
  });

  it("refuses a suite this watcher does not cover", () => {
    expect(dispatchProblem(run({ name: "CodeQL" }), input("cancelled"))).toContain("not one of");
  });

  it("refuses a run that is not on master or not from a push", () => {
    expect(dispatchProblem(run({ head_branch: "row-textarea-grow" }), input("cancelled"))).toContain("not one of");
    expect(dispatchProblem(run({ event: "pull_request" }), input("cancelled"))).toContain("not one of");
  });
});

describe("the watcher cannot silently stop watching", () => {
  it("triggers on every suite the module decides about", () => {
    expect(triggerList.slice().sort()).toEqual(WATCHED_WORKFLOWS.slice().sort());
  });

  it("does not decide the conclusion in the job condition, which is what made every run skipped", () => {
    expect(jobCondition).toContain("head_branch == 'master'");
    expect(jobCondition).toContain("event == 'push'");
    expect(jobCondition).not.toContain("conclusion");
  });

  it("does not name one suite in the job condition, so adding the second one is enough", () => {
    expect(jobCondition).not.toContain("E2E flows");
    expect(jobCondition).not.toContain("UI browser checks");
  });

  it("runs the module this spec drives, from master", () => {
    expect(alertWorkflow).toContain("actions/checkout@v4");
    expect(alertWorkflow).toContain("ref: master");
    expect(alertWorkflow).toContain("scripts/master-flows-alert.js");
    expect(alertWorkflow).toContain("decisionFor");
  });
});

describe("the alert keys on workflow names, not on the job ids that collide", () => {
  it("watches the names the two gating workflows actually carry", () => {
    const names = ["ui-e2e.yml", "e2e.yml"].map(
      (file) => (/^name: (.+)$/m.exec(read(`.github/workflows/${file}`)) || [])[1]
    );
    expect(names.slice().sort()).toEqual(WATCHED_WORKFLOWS.slice().sort());
    expect(triggerList.slice().sort()).toEqual(names.slice().sort());
  });

  it("shares one job id between the two suites, which is why nothing may key on it", () => {
    // The collision is real and deferred: renaming one side would fix the name
    // and could drop that suite out of a required check list this repository's
    // settings own, so it stays until someone can read them. Nothing in the
    // alert may depend on the job id, and nothing does.
    expect(jobIdsIn("ui-e2e.yml")).toEqual(["flows"]);
    expect(jobIdsIn("e2e.yml")).toEqual(["flows"]);
    expect(alertWorkflow).not.toContain("ui-flows");
  });

  it("keys a push run by its sha in both suites, so neither can supersede a push run", () => {
    expect(groupLine(uiWorkflow)).toContain("github.event_name == 'push' && github.sha");
    expect(groupLine(uiWorkflow)).toBe(groupLine(e2eWorkflow));
  });

  it("still cancels a superseded pull request run", () => {
    expect(uiWorkflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(e2eWorkflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });
});

// The master alert has to fire for every gating suite whose run on master did
// not finish, and it has to run at all in order to fire. On 2026-12-09 it did
// neither for the browser suite: it named only "E2E flows", and every one of its
// own runs for two days was `skipped`, so nothing reported four master commits
// (a8f4757c, 3fdab10a, 64b788d0, 23f5f8af) whose UI browser checks run was
// cancelled with no completed run behind it.
//
// It also has to close what it opened. An issue saying master has no finished run
// of a suite is answered by a finished green run of that suite on master, and
// nothing closed one: 37 issues opened over a single bad night still claimed master
// was red after it was green. The close is driven here too, and so is the label the
// workflow finds its own issues by, because a title carries the sha of the run that
// opened it and could never match a later run.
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
  ALERT_LABEL,
  decisionFor,
  titleFor,
  bodyFor,
  dispatchProblem,
  runAlert,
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

  it("says what the title's sha means, above the run link", () => {
    // The alert is not head-gated, so the sha in the title can be a commit master
    // has moved past. The body has to say so, and it has to say it before the
    // reader follows the run link.
    const body = bodyFor(uiCancelled);
    expect(body).toContain("This is the commit that failed.");
    expect(body).toContain("may no longer be master's head");
    expect(body).toContain("closes by itself when a green run of this suite lands on master's head");
    expect(body.indexOf("This is the commit that failed.")).toBeLessThan(body.indexOf(uiCancelled.html_url));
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
    expect(alertWorkflow).toContain("runAlert");
  });

  it("keeps no logic in the YAML, so the behaviour this spec drives is the behaviour that runs", () => {
    // Everything below this line is asserted against runAlert driven by a fake
    // client. A grep on the YAML could not tell a label lookup from a title match;
    // a call cannot drift from the function it calls.
    expect(alertWorkflow).not.toContain("github.rest");
    expect(alertWorkflow).toContain("await runAlert({ github, context, core })");
  });
});

describe("the alert keys on workflow names, and each check name means one suite", () => {
  it("watches the names the two gating workflows actually carry", () => {
    const names = ["ui-e2e.yml", "e2e.yml"].map(
      (file) => (/^name: (.+)$/m.exec(read(`.github/workflows/${file}`)) || [])[1]
    );
    expect(names.slice().sort()).toEqual(WATCHED_WORKFLOWS.slice().sort());
    expect(triggerList.slice().sort()).toEqual(names.slice().sort());
  });

  it("gives each suite its own check name, so evidence citing one names one suite", () => {
    // Both workflows named their only job `flows` until 2026-12-09. The rename waited until the
    // required status checks could be read: they are `main`, `typecheck`, `CodeQL` and `verdict`,
    // so renaming this job changes no required check.
    //
    // The invariant is that no two gating workflows answer to the same check name, so a reviewer
    // citing one is naming one suite - not that a workflow carries exactly one job. The browser
    // workflow gained `ui-scope` beside `ui-flows` (#2156) and this case reddened on a job the
    // alert never reads: an equality against a one-element list is a copy of the file, and it
    // fails on the next correct change. The names stay pinned as containment, because they are the
    // names evidence cites and a rename has to be a deliberate act.
    // The two files the watched names come from - a job id lives in a file, and the case above
    // pins each file's `name:` to the name the alert watches.
    const everyJob = ["ui-e2e.yml", "e2e.yml"].flatMap((file) => jobIdsIn(file));
    expect(new Set(everyJob).size).toBe(everyJob.length);
    expect(jobIdsIn("ui-e2e.yml")).toContain("ui-flows");
    expect(jobIdsIn("e2e.yml")).toContain("flows");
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

// ---------------------------------------------------------------------------
// The workflow body, driven against a fake tracker.
//
// The assertions above this line are about the module's decisions. These are
// about what the workflow does with them: which issue it creates, which it
// comments on, which it closes, and which it leaves alone. They read the store
// afterwards, so a title match or a missing label cannot walk past them the way
// it walks past a grep on the workflow text.
// ---------------------------------------------------------------------------

type FakeIssue = {
  number: number;
  title: string;
  body: string;
  labels: { name: string }[];
  state: string;
  comments: string[];
};

type FakeOptions = {
  run?: Run;
  headSha?: string | null;
  headThrows?: boolean;
  issues?: FakeIssue[];
  eventName?: string;
  payload?: any;
};

const uiIssue = (number = 200): FakeIssue => ({
  number,
  title: "master UI browser checks failure on 1111aaaa",
  body: "opened earlier",
  labels: [{ name: ALERT_LABEL }, { name: `${ALERT_LABEL}:ui-browser-checks` }],
  state: "open",
  comments: [],
});

const makeTracker = (options: FakeOptions = {}) => {
  const store: FakeIssue[] = (options.issues || []).map((issue) => ({
    ...issue,
    labels: issue.labels.map((label) => ({ ...label })),
    comments: [...issue.comments],
  }));
  const labels = new Set<string>(store.flatMap((issue) => issue.labels.map((label) => label.name)));
  const createdLabels: string[] = [];
  const labelsAtCreate: string[][] = [];
  const warnings: string[] = [];
  const infos: string[] = [];
  const failures: string[] = [];
  let next = store.reduce((max, issue) => Math.max(max, issue.number), 100) + 1;

  const github = {
    rest: {
      repos: {
        getBranch: async () => {
          if (options.headThrows) throw new Error("head unavailable");
          return { data: { commit: { sha: options.headSha === undefined ? null : options.headSha } } };
        },
      },
      actions: {
        getWorkflowRun: async () => ({ data: options.run }),
      },
      issues: {
        getLabel: async ({ name }: { name: string }) => {
          if (!labels.has(name)) {
            const error: any = new Error("Not Found");
            error.status = 404;
            throw error;
          }
          return { data: { name } };
        },
        createLabel: async ({ name }: { name: string }) => {
          labels.add(name);
          createdLabels.push(name);
          return { data: { name } };
        },
        listForRepo: async ({ state, labels: filter }: { state: string; labels: string }) => {
          const wanted = String(filter || "")
            .split(",")
            .filter(Boolean);
          return {
            data: store.filter(
              (issue) =>
                issue.state === state && wanted.every((name) => issue.labels.some((label) => label.name === name))
            ),
          };
        },
        create: async ({ title, body, labels: wanted }: any) => {
          // GitHub drops a label that does not exist, silently. Model that, so an
          // issue created before its label exists is created with fewer labels and
          // the later close cannot find it.
          const present = (wanted || []).filter((name: string) => labels.has(name));
          labelsAtCreate.push(present);
          const issue: FakeIssue = {
            number: next++,
            title,
            body,
            labels: present.map((name: string) => ({ name })),
            state: "open",
            comments: [],
          };
          store.push(issue);
          return { data: issue };
        },
        createComment: async ({ issue_number, body }: any) => {
          const issue = store.find((candidate) => candidate.number === issue_number);
          if (!issue) throw new Error(`no issue ${issue_number}`);
          issue.comments.push(body);
          return { data: {} };
        },
        update: async ({ issue_number, state }: any) => {
          const issue = store.find((candidate) => candidate.number === issue_number);
          if (!issue) throw new Error(`no issue ${issue_number}`);
          issue.state = state;
          return { data: issue };
        },
      },
    },
  };

  const core = {
    info: (message: string) => infos.push(message),
    warning: (message: string) => warnings.push(message),
    setFailed: (message: string) => failures.push(message),
  };

  const context = {
    eventName: options.eventName || "workflow_run",
    repo: { owner: "Zeyusss", repo: "Bingo" },
    payload: options.payload || { workflow_run: options.run },
  };

  const runOnce = () => runAlert({ github, context, core });
  const setRun = (next: Run) => {
    options.run = next;
    context.payload = { workflow_run: next };
  };

  return { store, labels, createdLabels, labelsAtCreate, warnings, infos, failures, runOnce, setRun };
};

const red = (over: Partial<Run> = {}) =>
  run({ conclusion: "failure", head_sha: "1111aaaa2222bbbb3333cccc4444dddd5555eeee", ...over });
const greenRun = (over: Partial<Run> = {}) =>
  run({ conclusion: "success", head_sha: "9999ffff8888eeee7777dddd6666cccc5555bbbb", ...over });

describe("a red master run", () => {
  it("creates the labels and then one issue, and the issue carries both", async () => {
    const tracker = makeTracker({ run: red() });
    const result = await tracker.runOnce();

    expect(result.action).toBe("opened");
    expect(tracker.createdLabels).toEqual([ALERT_LABEL, `${ALERT_LABEL}:ui-browser-checks`]);
    expect(tracker.store).toHaveLength(1);
    expect(tracker.store[0].labels.map((label) => label.name)).toEqual([
      ALERT_LABEL,
      `${ALERT_LABEL}:ui-browser-checks`,
    ]);
    // The labels existed before the issue did: a create that named a label which
    // was not there yet would have produced an issue without it.
    expect(tracker.labelsAtCreate[0]).toEqual([ALERT_LABEL, `${ALERT_LABEL}:ui-browser-checks`]);
  });

  it("comments on the open issue for that suite instead of opening a second one", async () => {
    const tracker = makeTracker({ run: red(), issues: [uiIssue()] });
    const result = await tracker.runOnce();

    expect(result.action).toBe("commented");
    expect(tracker.store).toHaveLength(1);
    expect(tracker.store[0].comments).toHaveLength(1);
    expect(tracker.store[0].comments[0]).toContain("still not green");
  });

  it("makes three red runs one issue and two comments", async () => {
    // Three pushes, so three different shas and three different titles: this is the
    // case a title match cannot pass, because every title it would look for is new.
    const tracker = makeTracker({ run: red({ head_sha: "1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa" }) });
    await tracker.runOnce();
    tracker.setRun(red({ head_sha: "2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb" }));
    await tracker.runOnce();
    tracker.setRun(red({ head_sha: "3333cccc3333cccc3333cccc3333cccc3333cccc" }));
    await tracker.runOnce();

    expect(tracker.store).toHaveLength(1);
    expect(tracker.store[0].comments).toHaveLength(2);
  });

  it("leaves the other suite's issue alone", async () => {
    const e2eIssue = { ...uiIssue(201), title: "master E2E flows failure on 1111aaaa", labels: [{ name: ALERT_LABEL }, { name: `${ALERT_LABEL}:e2e-flows` }] };
    const tracker = makeTracker({ run: red(), issues: [e2eIssue] });
    await tracker.runOnce();

    expect(tracker.store).toHaveLength(2);
    expect(tracker.store[0].state).toBe("open");
    expect(tracker.store[0].comments).toHaveLength(0);
  });
});

describe("a green master run", () => {
  it("closes the open issue for its own suite when it is master's head", async () => {
    const head = greenRun();
    const tracker = makeTracker({ run: head, headSha: head.head_sha, issues: [uiIssue()] });
    const result = await tracker.runOnce();

    expect(result.action).toBe("closed");
    expect(tracker.store[0].state).toBe("closed");
    expect(tracker.store[0].comments).toHaveLength(1);
    expect(tracker.store[0].comments[0]).toContain("not the landing of a particular fix");
  });

  it("does nothing when nothing is open", async () => {
    const head = greenRun();
    const tracker = makeTracker({ run: head, headSha: head.head_sha });
    const result = await tracker.runOnce();

    expect(result.action).toBe("none");
    expect(tracker.store).toHaveLength(0);
  });

  it("does nothing on a branch that is not master", async () => {
    const tracker = makeTracker({
      run: greenRun({ head_branch: "row-textarea-grow" }),
      headSha: greenRun().head_sha,
      issues: [uiIssue()],
    });
    const result = await tracker.runOnce();

    expect(result.action).toBe("none");
    expect(tracker.store[0].state).toBe("open");
  });

  it("does nothing to the other suite's issue", async () => {
    const e2eIssue = { ...uiIssue(201), title: "master E2E flows failure on 1111aaaa", labels: [{ name: ALERT_LABEL }, { name: `${ALERT_LABEL}:e2e-flows` }] };
    const head = greenRun();
    const tracker = makeTracker({ run: head, headSha: head.head_sha, issues: [e2eIssue] });
    await tracker.runOnce();

    expect(tracker.store[0].state).toBe("open");
    expect(tracker.store[0].comments).toHaveLength(0);
  });

  it("closes nothing when master's head cannot be read", async () => {
    const head = greenRun();
    const tracker = makeTracker({ run: head, headThrows: true, issues: [uiIssue()] });
    const result = await tracker.runOnce();

    expect(result.action).toBe("none");
    expect(tracker.store[0].state).toBe("open");
    expect(tracker.warnings.join("\n")).toContain("could not be read");
  });

  it("warns when the label it needs is missing, instead of reporting a clean nothing-to-close", async () => {
    const head = greenRun();
    const tracker = makeTracker({ run: head, headSha: head.head_sha });
    await tracker.runOnce();

    expect(tracker.warnings.join("\n")).toContain("label does not exist");
    expect(tracker.infos.join("\n")).not.toContain("nothing to close");
  });
});

describe("two pushes interleaving", () => {
  it("does not let a slow green run close the issue a faster red run just opened", async () => {
    // Push A is green and slow, push B is red and fast. B completes first and opens
    // the issue; A completes second, and master's head is B, so A must close nothing.
    const pushA = greenRun({ head_sha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111" });
    const pushB = red({ head_sha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222" });
    const tracker = makeTracker({ run: pushB, headSha: pushB.head_sha });

    const redResult = await tracker.runOnce();
    expect(redResult.action).toBe("opened");

    const greenResult = await runAlert({
      github: {
        rest: {
          repos: { getBranch: async () => ({ data: { commit: { sha: pushB.head_sha } } }) },
          actions: { getWorkflowRun: async () => ({ data: pushA }) },
          issues: {
            getLabel: async () => ({ data: {} }),
            createLabel: async () => ({ data: {} }),
            listForRepo: async () => ({ data: tracker.store }),
            create: async () => ({ data: {} }),
            createComment: async () => ({ data: {} }),
            update: async () => ({ data: {} }),
          },
        },
      },
      context: { eventName: "workflow_run", repo: { owner: "Zeyusss", repo: "Bingo" }, payload: { workflow_run: pushA } },
      core: { info: () => {}, warning: () => {}, setFailed: () => {} },
    });

    expect(greenResult.action).toBe("none");
    expect(greenResult.reason).toContain("does not speak for master's state");
    expect(tracker.store[0].state).toBe("open");
    expect(tracker.store[0].comments).toHaveLength(0);
  });
});

describe("a manual dispatch", () => {
  it("opens an issue that says it came from a dispatch", async () => {
    const cancelled = red({ conclusion: "cancelled" });
    const tracker = makeTracker({
      run: cancelled,
      eventName: "workflow_dispatch",
      payload: { inputs: { run_id: "48240843025", conclusion: "cancelled" } },
    });
    const result = await tracker.runOnce();

    expect(result.action).toBe("opened");
    expect(tracker.store[0].body).toContain("came from a manual dispatch");
  });

  it("refuses a dispatch that claims a conclusion the run did not have", async () => {
    const cancelled = red({ conclusion: "cancelled" });
    const tracker = makeTracker({
      run: cancelled,
      eventName: "workflow_dispatch",
      payload: { inputs: { run_id: "48240843025", conclusion: "failure" } },
    });
    await tracker.runOnce();

    expect(tracker.store).toHaveLength(0);
    expect(tracker.failures.join("\n")).toContain('concluded "cancelled"');
  });
});

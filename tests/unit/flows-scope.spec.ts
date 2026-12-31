import { triggerProblem } from "../helpers/workflow-triggers";
// The decision that lets a docs-only pull request skip the end-to-end flows, and - the part that
// matters more - every case where it must not. The flows start the real services against throwaway
// Mongo, Redis and a mail catcher, so a change to a service, a package, the schema or the suite
// itself is exactly what they exist to catch, and each case below that names one of those is the
// proof that the filter cannot swallow it.
//
// Two of these cases are about the workflow rather than the script, because the script alone cannot
// stop the defect coming back: a `paths:` filter restored on the trigger would make the whole
// decision moot by never creating the run, and a `flows` job that stopped depending on the scope
// job would run the suite while the scope job's answer went unread.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const SCRIPT = path.join(__dirname, "../../scripts/flows-scope.mjs");
const WORKFLOW = path.join(__dirname, "../../.github/workflows/e2e.yml");

// What a `pull_request:` trigger may carry, read as a trigger rather than as text. A trigger with
// no content is the only shape that cannot filter: every key GitHub accepts there - `paths`,
// `paths-ignore`, `types`, `branches` - decides whether the run exists at all, which is the defect.
// One reader for every spec that parses a workflow's triggers, so a spelling one of them learns
// is a spelling all of them read: tests/helpers/workflow-triggers.ts.

/**
 * The decision from a compare answer, the way the workflow hands it over.
 *
 * `answer` is the JSON the compare endpoint returns, written to a file and passed with
 * `--compare-json`. The page size matters here and cannot be asserted from the workflow: a `.files`
 * array at the endpoint's 300-file page is the first page of a larger diff, so a list that short is
 * not a list of the whole change.
 */
const decideFromCompare = (answer: unknown, event = "pull_request") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-compare-"));
  try {
    const answerFile = path.join(dir, "compare.json");
    fs.writeFileSync(answerFile, JSON.stringify(answer));
    const out = path.join(dir, "out.txt");
    const stdout = execFileSync(
      process.execPath,
      [SCRIPT, "--compare-json", answerFile, "--event", event, "--github-output", out],
      { encoding: "utf8" },
    );
    return { needed: fs.readFileSync(out, "utf8").includes("needed=true"), stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const compareAnswer = (files: string[]) => ({ files: files.map((filename) => ({ filename, status: "modified" })) });

/**
 * The decision from a compare answer written as raw bytes rather than as an object.
 *
 * `JSON.stringify` can only produce answers that are whole, and the shapes that matter most here are
 * the ones it cannot: a file that stops mid-object, which is what an interrupted or timed-out call
 * leaves, and a body that is not JSON at all, which is what a proxy or an HTML error page leaves.
 */
const decideFromRawCompare = (raw: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-raw-"));
  try {
    const answerFile = path.join(dir, "compare.json");
    fs.writeFileSync(answerFile, raw);
    const out = path.join(dir, "out.txt");
    const stdout = execFileSync(
      process.execPath,
      [SCRIPT, "--compare-json", answerFile, "--event", "pull_request", "--github-output", out],
      { encoding: "utf8" },
    );
    return { needed: fs.readFileSync(out, "utf8").includes("needed=true"), stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const decide = (files: string[], event = "pull_request") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-"));
  try {
    const listFile = path.join(dir, "files.txt");
    fs.writeFileSync(listFile, files.join("\n"));
    const stdout = execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", event], { encoding: "utf8" });
    return { needed: !stdout.includes("e2e-flows scope: skip"), stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe("whether the end-to-end flows run", () => {
  it("runs them for a service change, because the flows drive the real services", () => {
    const { needed, stdout } = decide(["apps/order-service/src/controllers/order/cases.ts"]);
    expect(needed).toBe(true);
    expect(stdout).toContain("cases.ts is not a jest test");
  });

  it("runs them for a package change, a schema change and a dependency change", () => {
    expect(decide(["packages/libs/message-read.ts"]).needed).toBe(true);
    expect(decide(["prisma/schema.prisma"]).needed).toBe(true);
    expect(decide(["package.json"]).needed).toBe(true);
    expect(decide(["prisma/migrations/20261201_add_column/migration.sql"]).needed).toBe(true);
  });

  it("runs them for a change to the suite itself, which is what they are", () => {
    expect(decide(["tests/e2e/flows.mjs"]).needed).toBe(true);
    expect(decide(["tests/integration/order-flow.spec.ts"]).needed).toBe(true);
    expect(decide([".github/workflows/e2e.yml"]).needed).toBe(true);
  });

  it("skips them when every changed file is a jest spec the services never load, or documentation", () => {
    const { needed, stdout } = decide([
      "apps/order-service/src/controllers/order/cases.spec.ts",
      "packages/libs/message-read.test.ts",
      "tests/unit/some-unit.spec.ts",
      "docs/setup.md",
      "README.md",
    ]);
    expect(needed).toBe(false);
    expect(stdout).toContain("e2e-flows scope: skip");
  });

  it("runs them for an empty diff, a push and a diff it cannot read", () => {
    expect(decide([]).needed).toBe(true);
    expect(decide(["docs/setup.md"], "push").needed).toBe(true);
    // A base that does not resolve is not an empty diff: the script has to say so and run.
    //
    // The event is set in the environment this invocation runs under, not inherited from the runner.
    // It used to be left out, and the script reads `GITHUB_EVENT_NAME` - `pull_request` on a pull and
    // `push` on master - so with the event short-circuit in front of the read, a push returned before
    // the base was ever tried. This case then passed on every pull request and red master the moment
    // it landed, which is the same trap the case below carries a comment about.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-base-"));
    try {
      const runBase = (event: string) => {
        const out = path.join(dir, `base-${event}.txt`);
        const stdout = execFileSync(
          process.execPath,
          [SCRIPT, "--base", "origin/does-not-exist", "--github-output", out],
          { encoding: "utf8", env: { ...process.env, GITHUB_EVENT_NAME: event } },
        );
        return { stdout, needed: fs.readFileSync(out, "utf8") };
      };
      const fromPull = runBase("pull_request");
      expect(fromPull.stdout).toContain("could not be read");
      expect(fromPull.stdout).toContain("so the flows run");
      expect(fromPull.needed).toContain("needed=true");

      // And the same invocation under the other ambient value answers the other documented way,
      // which is what proves the variable the case sets is the one the script read: a push is
      // decided by the event before any base is touched. Two events, two sentences, each asserted -
      // so a later edit that drops the environment line reds here on master instead of passing
      // every pull request, which is how this case was found.
      const fromPush = runBase("push");
      expect(fromPush.stdout).toContain("not a pull request");
      expect(fromPush.stdout).not.toContain("could not be read");
      expect(fromPush.needed).toContain("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs them when the list it was given cannot be read, and keeps that apart from an empty one", () => {
    // The workflow now writes the changed-file list from the API and passes it with `--files`. When
    // the API does not answer, no file is written at all - so the arm that decides is the read
    // failure, not an empty list. Both run the suite, and they are different facts: one says the
    // diff could not be read, the other says the diff was read and held nothing. A skip in either
    // is the silent skip this workflow's `paths:` filter used to be.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-unreadable-"));
    try {
      const missing = path.join(dir, "never-written.txt");
      const out = path.join(dir, "out.txt");
      const stdout = execFileSync(
        process.execPath,
        [SCRIPT, "--files", missing, "--event", "pull_request", "--github-output", out],
        { encoding: "utf8" },
      );
      expect(stdout).toContain("could not be read");
      expect(stdout).toContain("so the flows run");
      expect(fs.readFileSync(out, "utf8")).toContain("needed=true");

      const empty = path.join(dir, "empty.txt");
      fs.writeFileSync(empty, "");
      const emptyOut = path.join(dir, "empty-out.txt");
      const emptyStdout = execFileSync(
        process.execPath,
        [SCRIPT, "--files", empty, "--event", "pull_request", "--github-output", emptyOut],
        { encoding: "utf8" },
      );
      expect(emptyStdout).toContain("read and lists no files");
      // Not the read-failure sentence: the file was read, and it was empty.
      expect(emptyStdout).not.toContain("could not be read (");
      expect(fs.readFileSync(emptyOut, "utf8")).toContain("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs them when the compare answer is a page of a larger diff, and skips a list that is not one", () => {
    // The page, not the caller's per_page: the endpoint returns up to 300 files inline and paginates
    // the rest, so exactly 300 may be the first page of a bigger change. A case is the only thing
    // that can hold that - the workflow used to carry `-ge 300` as a string, which a green says
    // nothing about.
    const docs = Array.from({ length: 299 }, (_, index) => `docs/page-${index}.md`);
    expect(decideFromCompare(compareAnswer(docs)).needed).toBe(false);
    const atThePage = decideFromCompare(compareAnswer([...docs, "docs/page-299.md"]));
    expect(atThePage.needed).toBe(true);
    expect(atThePage.stdout).toContain("which is the endpoint's page");
    // And a service file in the first page still runs the suite, so the cap is not the only arm.
    expect(decideFromCompare(compareAnswer(["apps/order-service/src/main.ts"])).needed).toBe(true);
    // An answer with no files array is a read that could not be made, not an empty diff.
    const noArray = decideFromCompare({ message: "Not Found" });
    expect(noArray.needed).toBe(true);
    expect(noArray.stdout).toContain("the compare answer at");
  });

  it("runs them when the answer is not whole, and says which shape it was", () => {
    // The shapes an interrupted or wrong call leaves behind. The first is the one this cut creates
    // on purpose: `--max-time` on the `curl` exists to turn a hung call into a truncated file
    // rather than a cancelled job, so a truncated file is a shape this cut has to hold. A file that
    // stops mid-JSON is not an answer that says "no files", and it must not be read as one.
    const truncated = decideFromRawCompare('{"files":[{"filename":"apps/order-service/src/main.ts"');
    expect(truncated.needed).toBe(true);
    expect(truncated.stdout).toContain("the compare answer at");
    expect(truncated.stdout).toContain("could not be read");

    // A body that is not JSON at all - a proxy's error page, an HTML 502 - lands in the same arm
    // and says the same sentence, because both are "this is not an answer I can read".
    const notJson = decideFromRawCompare("<html><body>502 Bad Gateway</body></html>");
    expect(notJson.needed).toBe(true);
    expect(notJson.stdout).toContain("could not be read");

    // And the third shape is NOT that one. An answer that was read and held no files is a different
    // fact from an answer that could not be read, and the two sentences are the whole point of
    // keeping the arms apart - a `files: []` that borrowed the read-failure sentence would tell a
    // reader the call failed when it answered.
    const empty = decideFromCompare({ files: [] });
    expect(empty.needed).toBe(true);
    // Asserted positively. A case built only from "does not contain the read-failure sentence"
    // passes if this sentence becomes empty, or says something else entirely wrong.
    expect(empty.stdout).toContain("read and lists no files");
    // And the two sentences compared to each other rather than each to a literal, so an edit that
    // collapses them into one string reds even if both are reworded on the way.
    // The whole sentence after the prefix, for both shapes. The first version of this matched only
    // `run - ` / `skip - `, which the unreadable arm does not print - so it returned "" for both
    // unreadable shapes and the two comparisons below were comparing a sentence to an empty string.
    // Measured: "" , "" and the real sentence, with the positive assertion carrying the case alone.
    const sentenceOf = (stdout: string) => (stdout.match(/^e2e-flows scope: (.+)$/m) ?? [])[1] ?? "";
    expect(sentenceOf(empty.stdout)).not.toBe(sentenceOf(truncated.stdout));
    expect(sentenceOf(empty.stdout)).not.toBe(sentenceOf(notJson.stdout));
  });

  it("writes the decision where the workflow reads it, for both answers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-out-"));
    try {
      const listFile = path.join(dir, "files.txt");
      fs.writeFileSync(listFile, "docs/setup.md");
      const skipOut = path.join(dir, "skip.txt");
      // The event is named, not inherited. The script falls back to GITHUB_EVENT_NAME, which is
      // `push` in the job that runs this suite on master - and a push always runs the flows - so the
      // same case passed on every pull request and red on master the moment it landed. A case whose
      // answer depends on the runner it happens to be under is not a case about the script.
      execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", "pull_request", "--github-output", skipOut], { encoding: "utf8" });
      expect(fs.readFileSync(skipOut, "utf8").trim()).toBe("needed=false");

      fs.writeFileSync(listFile, "apps/order-service/src/main.ts");
      const runOut = path.join(dir, "run.txt");
      execFileSync(process.execPath, [SCRIPT, "--files", listFile, "--event", "pull_request", "--github-output", runOut], { encoding: "utf8" });
      expect(fs.readFileSync(runOut, "utf8").trim()).toBe("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the workflow that reads the decision", () => {
  const workflow = fs.readFileSync(WORKFLOW, "utf8");

  it("takes the event from the flag, and falls back to the runner's environment without one", () => {
    // The fallback is the trap this case exists to pin: with no --event the script reads
    // GITHUB_EVENT_NAME, so a docs-only diff skips under a pull request and runs under a push. Both
    // answers are right for the workflow, which passes --event explicitly - but a case that leaves
    // the flag out is asking the runner a question, and the runner answers differently on master.
    //
    // Both halves drive `--compare-json`, which is the entry point the workflow uses. This case used
    // to drive `--files`, and that is how the workflow's own path went untested: with the answer
    // file passed on every event, the event rule has to be consulted before the read, and a case
    // that drove the other entry point could not tell whether it was.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-event-"));
    try {
      const answerFile = path.join(dir, "compare.json");
      fs.writeFileSync(answerFile, JSON.stringify(compareAnswer(["docs/setup.md"])));
      const named = path.join(dir, "named.txt");
      execFileSync(process.execPath, [SCRIPT, "--compare-json", answerFile, "--event", "pull_request", "--github-output", named], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: "push" },
      });
      expect(fs.readFileSync(named, "utf8").trim()).toBe("needed=false");

      const inherited = path.join(dir, "inherited.txt");
      execFileSync(process.execPath, [SCRIPT, "--compare-json", answerFile, "--github-output", inherited], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: "push" },
      });
      expect(fs.readFileSync(inherited, "utf8").trim()).toBe("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says an event with no comparison has none, rather than that an answer could not be read", () => {
    // `workflow_dispatch` and a push write no compare answer at all: there is no comparison to ask
    // for. The step above still passes the path to this script, so it is handed a file that does not
    // exist - and before this case it took the unreadable arm and printed "the compare answer at ...
    // could not be read", which is true of the file and false of the reason. A safe decision with a
    // false reason is still a false reason, and the reason is the whole product of this job.
    //
    // The path is the workflow's own: `--compare-json` with a file that is not there.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-scope-dispatch-"));
    try {
      for (const event of ["workflow_dispatch", "push"]) {
        const out = path.join(dir, `${event}.txt`);
        const stdout = execFileSync(
          process.execPath,
          [SCRIPT, "--compare-json", path.join(dir, "never-written.json"), "--event", event, "--github-output", out],
          { encoding: "utf8" },
        );
        expect(stdout).toContain("not a pull request");
        expect(stdout).not.toContain("could not be read");
        expect(fs.readFileSync(out, "utf8")).toContain("needed=true");
      }
      // And a pull request with the same missing file is the other sentence: the read really did
      // fail there, and the two must not collapse into one another in either direction.
      const prOut = path.join(dir, "pr.txt");
      const prStdout = execFileSync(
        process.execPath,
        [SCRIPT, "--compare-json", path.join(dir, "never-written.json"), "--event", "pull_request", "--github-output", prOut],
        { encoding: "utf8" },
      );
      expect(prStdout).toContain("could not be read");
      expect(prStdout).not.toContain("not a pull request");
      expect(fs.readFileSync(prOut, "utf8")).toContain("needed=true");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the changed files from the compare API and never clones the history", () => {
    // The scope job cloned the full history (`fetch-depth: 0`) so it could diff against the base.
    // That clone's cost is the repository's history, and history only grows: on 27 Dec one took
    // four minutes fifty-seven inside a five-minute budget and the gate was cancelled, which reds
    // the pull and runs the full suite anyway. The list comes from the compare API now and the
    // clone is shallow, so the first step's cost is bounded by the repository, not by its history.
    const lines = workflow.split("\n");
    const scopeAt = lines.findIndex((line: string) => /^ {2}e2e-scope:$/.test(line));
    const flowsAt = lines.findIndex((line: string) => /^ {2}flows:$/.test(line));
    expect(scopeAt).toBeGreaterThan(-1);
    expect(flowsAt).toBeGreaterThan(scopeAt);
    const job = lines.slice(scopeAt, flowsAt).join("\n");
    // Read as a YAML key, not as text: the comment above the checkout names `fetch-depth: 0` in
    // prose to say what it used to be, and a substring search cannot tell that from the setting.
    expect(job).not.toMatch(/^\s+fetch-depth: 0$/m);
    expect(job).toMatch(/^\s+fetch-depth: 1$/m);
    expect(job).toContain("timeout-minutes: 10");
    expect(job).toContain('--compare-json "$RUNNER_TEMP/compare.json"');
    expect(job).toContain("/compare/$COMPARE");
    // One event has a comparison worth asking for. A push does not: the decision ignores the file
    // list for every event that is not a pull request, so `before...sha` could not change an answer
    // - it was fetched and never read, which is a guard-shaped waste in the cut about a guard. The
    // empty case covers every other event, which is why it is handled first.
    expect(job).toContain("github.event.pull_request.base.sha");
    expect(job).not.toContain("github.event.before");
    // The file is written only when the API answered, so a failed call leaves the next step with a
    // path that does not exist - the unreadable arm asserted above. A call that answered at the
    // compare endpoint's cap is treated the same way, because a short list is not a full one.
    expect(job).toContain("if ! curl -fsSL");
    // No count and no cap in the workflow: the page size is a fact about the answer, and it is read
    // by the script's own cases. A shell comparison here would be a green that says the line exists.
    // Matched as the shell test it was, not as the substring "300": the comment above the step names
    // the endpoint's page in prose, and a substring search cannot tell a test from a sentence about
    // one - the same trap `fetch-depth: 0` set in this file's own assertions.
    expect(job).not.toMatch(/"\$count"\s+-ge\s+300/);
    expect(job).not.toContain("changed-files.txt");
  });

  it("bounds the compare call, so a hung request is the unreadable arm and not a cancelled job", () => {
    // The job's budget was widened to ten minutes for this call, and a call with no bound of its own
    // spends whatever budget it is given: a compare request that hangs ends the job `cancelled`,
    // which reds the pull and runs the suite anyway - the incident the widening was for, with a
    // wider window. A bounded call fails as a call, writes no answer, and lands in the arm that runs
    // the suite and says why.
    //
    // Read off the step that makes the call, found by its id, so the assertion cannot be satisfied
    // by a `timeout-minutes` or a `--max-time` in some other job's step.
    const lines = workflow.split("\n");
    const changedAt = lines.findIndex((line: string) => /^ {8}id: changed$/.test(line));
    expect(changedAt).toBeGreaterThan(-1);
    let startAt = -1;
    for (let index = changedAt; index >= 0; index -= 1) {
      if (/^ {6}- /.test(lines[index])) {
        startAt = index;
        break;
      }
    }
    expect(startAt).toBeGreaterThan(-1);
    const block: string[] = [];
    for (let index = startAt; index < lines.length; index += 1) {
      if (index > startAt && /^ {6}- /.test(lines[index])) break;
      block.push(lines[index]);
    }
    const step = block.join("\n");
    expect(step).toMatch(/^ {8}timeout-minutes: \d+$/m);
    expect(step).toMatch(/--max-time \d+/);
    expect(step).toMatch(/--connect-timeout \d+/);
    // Presence is not the property a tuning edit breaks. The three numbers have to keep their
    // order: a connect timeout longer than the whole request's budget, or a request budget longer
    // than the step's own, leaves both flags present and the bound useless.
    const numberOf = (pattern: RegExp) => Number((step.match(pattern) ?? [])[1]);
    const maxTime = numberOf(/--max-time (\d+)/);
    const connectTime = numberOf(/--connect-timeout (\d+)/);
    const stepBudget = numberOf(/^ {8}timeout-minutes: (\d+)$/m);
    expect(connectTime).toBeGreaterThan(0);
    expect(connectTime).toBeLessThanOrEqual(maxTime);
    expect(maxTime).toBeLessThan(stepBudget * 60);
  });

  it("does not filter the pull request, because a filtered-out workflow creates no run", () => {
    expect(triggerProblem(workflow)).toBeNull();
  });

  it("reads a flow-mapping trigger as a pull request trigger, which is the spelling a regex reader missed", () => {
    // The reader is shared with the other workflow specs, and this is the case that proves it: the
    // flow-mapping spelling runs on every pull request, and a reader anchored on `^  pull_request:`
    // answered "no pull_request trigger" for it. A guard that reds on a correct workflow is the
    // failure mode that teaches people to stop reading guards.
    const workflow = "on: {push: {branches: [master]}, pull_request:}\njobs:\n  flows:\n";
    expect(triggerProblem(workflow)).toBeNull();
  });


  it("gates the flows on the scope job, and skips them only on an explicit false", () => {
    const scopeJob = /^ {2}e2e-scope:\n/m.test(workflow);
    expect(scopeJob).toBe(true);
    expect(workflow).toContain("needed: ${{ steps.scope.outputs.needed }}");
    expect(workflow).toContain("node scripts/flows-scope.mjs");
    // The gate itself, read as text because it is text: `needs` alone would let a failed scope job
    // take the flows down with it, and `if:` alone would run them whatever the scope said.

    // And the condition itself, held the way the sibling gate in `ui-e2e.yml` is held: both clauses
    // required, and the condition EVALUATED over the four values the output can carry rather than
    // matched as one string. A string assertion passes on a condition reworded around it; this one
    // has to be rewritten to pass, because a clause it does not know throws.
    const lines = workflow.split("\n");
    const at = lines.findIndex((line: string) => /^ {2}flows:$/.test(line));
    expect(at).toBeGreaterThan(-1);
    const block: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (/^ {2}\S/.test(line)) break;
      block.push(line);
    }
    // The dependency, asserted on the job's own block rather than across the file. A `needs:` line
    // in any other job satisfies a file-wide match while this one declares none - and with none,
    // `needs.e2e-scope.outputs.needed` stops being a context GitHub fills: the gate goes quiet and
    // the suite runs on every pull, while every assertion about the condition's text stays true.
    // Measured on the sibling gate in `ui-e2e.yml`, where the file-wide assertion was absent
    // entirely: removing the line left it 17 of 17 green.
    expect(block.join("\n")).toMatch(/^ {4}needs: e2e-scope$/m);
    const condition = block.find((line: string) => /^ {4}if: /.test(line));
    expect(condition).toBeTruthy();
    const clauses = condition!.replace(/^ {4}if: /, "").split("&&").map((clause) => clause.trim());
    // `always()` is what keeps a failed or cancelled scope from taking the flows down with it:
    // GitHub skips a dependent job by default when the job it needs did not succeed.
    expect(clauses).toContain("always()");
    expect(clauses).toContain("needs.e2e-scope.outputs.needed != 'false'");
    const runs = (needed: string | undefined) =>
      clauses.every((clause) => {
        if (clause === "always()") return true;
        if (clause === "needs.e2e-scope.outputs.needed != 'false'") return needed !== "false";
        throw new Error(`the gate carries a clause this case does not know: ${clause}`);
      });
    // A cancelled scope writes no output at all, so the empty value is the one that matters: it must
    // run the suite. Only an explicit `false` from the decision may skip it.
    expect(runs(undefined)).toBe(true);
    expect(runs("")).toBe(true);
    expect(runs("true")).toBe(true);
    expect(runs("false")).toBe(false);
    // And the output the gate reads is declared by the job it names. Without it the expression is
    // empty on every run: the suite then always runs, which is safe, and the saving is gone silently.
    expect(workflow).toMatch(/^ {4}outputs:\n {6}needed: \$\{\{ steps\.scope\.outputs\.needed \}\}$/m);
  });

  it("keeps a crashed scope script a failed step rather than a successful tee", () => {
    // The step's command is a pipeline: `node ... | tee -a "$GITHUB_STEP_SUMMARY"`. A pipeline
    // exits with the status of its last command, and `tee` succeeds whenever it can write, so
    // without `pipefail` a scope script that died still reports a successful step. The suite then
    // sees a green check whose output is empty, which is the shape that reads as clean - and the
    // money reviewer proved it: deleting the line left every case green.
    //
    // Read as text because the workflow is text; the step is found by its id first, so the
    // assertion cannot be satisfied by a `pipefail` in some other job's step.
    const lines = workflow.split("\n");
    const idAt = lines.findIndex((line: string) => /^ {8}id: scope$/.test(line));
    expect(idAt).toBeGreaterThan(-1);
    const runAt = lines.findIndex((line: string, index: number) => index > idAt && /^ {8}run: \|$/.test(line));
    expect(runAt).toBeGreaterThan(idAt);
    const block: string[] = [];
    for (const line of lines.slice(runAt + 1)) {
      if (line.trim() === "") continue;
      if (line.length - line.trimStart().length <= 8) break;
      block.push(line.trim());
    }
    const pipefail = block.indexOf("set -o pipefail");
    const scope = block.findIndex((line: string) => line.startsWith("node scripts/flows-scope.mjs"));
    expect(pipefail).toBeGreaterThan(-1);
    expect(scope).toBeGreaterThan(pipefail);
    expect(block.some((line: string) => line.includes("| tee"))).toBe(true);
  });
});


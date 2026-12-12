// What the master alert has to notice, and what an unfinished run leaves
// unproven. The keys are workflow names, not job ids: until 2026-12-09 both
// gating workflows named their only job `flows`, so a job id could not tell the
// two suites apart and every piece of evidence that cited "the flows check" was
// ambiguous because of it.
//
// This is a module so a unit test can drive the decision the workflow makes, and
// it has to be testable because the workflow cannot show the decision itself:
// every run of it for the two days before 2026-12-09 was `skipped`, which is
// what the job condition said for a successful run and what a watcher that never
// fired looks like from outside. The job now runs whenever a master push finishes
// either suite and logs the reason it did not alert, so "no alert" is a line in a
// log rather than an absence.

const SUITES = {
  "E2E flows": {
    proves: "the paid order, its cancellation and the refund",
  },
  "UI browser checks": {
    proves: "the browser click flows over the user, seller and admin UIs",
  },
};

const WATCHED_WORKFLOWS = Object.keys(SUITES);

const shortSha = (run) => String(run.head_sha || "").slice(0, 8);

// The label the alert puts on every issue it opens, and one per suite beside it.
// The workflow finds its own issues by these labels rather than by title: a title
// carries the sha of the run that opened it, so matching on it could only ever
// find that same run again, and a suite that went red on five commits in a row
// produced five issues that no later run could tell apart from a stranger's.
const ALERT_LABEL = "master-alert";

function slugFor(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function labelsFor(run) {
  return [ALERT_LABEL, `${ALERT_LABEL}:${slugFor(run && run.name)}`];
}

// The decision, with its reason attached so the workflow can log why it did
// nothing. Every way of not alerting is a reason, never a silence.
function decisionFor(run) {
  if (!run || typeof run.name !== "string") {
    return { alert: false, reason: "the payload carried no run name" };
  }
  if (!WATCHED_WORKFLOWS.includes(run.name)) {
    return {
      alert: false,
      reason: `"${run.name}" is not one of the watched suites (${WATCHED_WORKFLOWS.join(", ")})`,
    };
  }
  if (run.head_branch !== "master") {
    return { alert: false, reason: `${run.name} finished on "${run.head_branch}", not master` };
  }
  if (run.event !== "push") {
    return { alert: false, reason: `${run.name} finished for a "${run.event}" event, not a push` };
  }
  if (run.status !== "completed") {
    return { alert: false, reason: `${run.name} is ${run.status}, not completed` };
  }
  if (run.conclusion === "success") {
    return { alert: false, reason: `${run.name} succeeded on ${shortSha(run)}` };
  }
  return { alert: true, reason: `${run.name} finished ${run.conclusion} on ${shortSha(run)}` };
}

// One issue per unfinished run, so the suite name is in the title: two suites on
// the same commit both failing must not collapse into one issue, and the tracker
// has to say which suite a reader has to re-run.
function titleFor(run) {
  return `master ${run.name} ${run.conclusion} on ${shortSha(run)}`;
}

function bodyFor(run, options = {}) {
  const suite = SUITES[run.name];
  const lines = [];
  if (options.repeat) {
    lines.push(
      `**master is still not green in this suite.** The run below finished \`${run.conclusion}\` on master after the one this issue was opened for, so the issue stays open and lists it here.`
    );
  }
  if (options.manual) {
    lines.push(
      `**This issue came from a manual dispatch of this workflow, not from a run finishing.** It was fired to prove the alert path can write an issue; the run below really did finish \`${run.conclusion}\`.`
    );
  }
  lines.push(
    `The \`${run.name}\` run on master for \`${run.head_sha}\` finished **${run.conclusion}**, so this commit has no finished run of that suite: ${suite.proves} were not confirmed.`,
    "",
    // The alert is not head-gated, and it must not be: both suites are path
    // filtered, so a docs-only commit can be master's head with no run of either
    // suite, and a red run superseded by one would then be reported nowhere at
    // all. A stale title is the smaller wrong, so the title's sha is explained
    // here instead.
    "This is the commit that failed. It may no longer be master's head - if master has moved past it, check whether the newer commit fixed it before you start. This issue closes by itself when a green run of this suite lands on master's head.",
    "",
    `- run: ${run.html_url}`,
    `- event: \`${run.event}\`, branch \`${run.head_branch}\`, attempt ${run.run_attempt}`,
    `- commit: ${run.head_sha}`,
    "",
    "A cancelled run is not a failure and not a pass. Both gating suites key their push concurrency group by the commit sha, so a newer push to master cannot cancel this run: a cancelled run was cancelled from the run page or lost its runner. Re-run it from the run page, or push a follow-up commit, so this sha gets a finished run."
  );
  return lines.join("\n");
}

// Whether this run is the event that answers an open alert. The issue says master
// has no finished run of that suite, and the claim is answered by a finished
// green run of the same suite on master. It is deliberately not keyed to the fix
// landing: a fix can land and the next run can still be red, and master can go
// green on a commit that is not the fix at all (a revert, or a flake that does not
// come back). The tracker follows master's state either way, because that is the
// question a reader clicking through the repository is asking.
function resolutionFor(run) {
  if (!run || typeof run.name !== "string") {
    return { resolve: false, reason: "the payload carried no run name" };
  }
  if (!WATCHED_WORKFLOWS.includes(run.name)) {
    return { resolve: false, reason: `"${run.name}" is not one of the watched suites` };
  }
  if (run.head_branch !== "master") {
    return { resolve: false, reason: `${run.name} finished on "${run.head_branch}", not master` };
  }
  if (run.event !== "push") {
    return { resolve: false, reason: `${run.name} finished for a "${run.event}" event, not a push` };
  }
  if (run.status !== "completed") {
    return { resolve: false, reason: `${run.name} is ${run.status}, not completed` };
  }
  if (run.conclusion !== "success") {
    return {
      resolve: false,
      reason: `${run.name} finished ${run.conclusion} on ${shortSha(run)}, which is an alert, not a resolution`,
    };
  }
  return {
    resolve: true,
    suite: run.name,
    reason: `${run.name} succeeded on ${shortSha(run)}, which answers an open alert for it`,
  };
}

// Whether a green run speaks for master's state right now. It only does if it is
// the head of master. Push A can be green and slow while push B breaks something
// and fails fast, so A completes after B: closing on A's completion would clear
// the issue B had just opened, and the tracker would say green while master is
// red - the defect this change exists to remove, one layer up. Neither suite
// cancels the other on push, so completion order is free.
function resolutionApplies(resolution, run, headSha) {
  if (!resolution || !resolution.resolve) {
    return { apply: false, reason: (resolution && resolution.reason) || "this run is not a resolution" };
  }
  if (!headSha) {
    return {
      apply: false,
      reason: "master's head could not be read, so no run can be shown to speak for it",
    };
  }
  if (String(run.head_sha) !== String(headSha)) {
    return {
      apply: false,
      reason: `${shortSha(run)} succeeded but master's head is ${String(headSha).slice(0, 8)}; a run that is not the head does not speak for master's state`,
    };
  }
  return { apply: true, reason: resolution.reason };
}

// What the closing comment says. It names the green run and states the reason the
// close follows master's state rather than the landing of a fix, so a reader who
// saw the red commit in the history is not left wondering why the issue went away.
function resolvedBodyFor(run) {
  return [
    `\`${run.name}\` finished **success** on master at \`${run.head_sha}\`, so master has a finished green run of this suite again: ${SUITES[run.name].proves} are confirmed.`,
    "",
    `- run: ${run.html_url}`,
    `- commit: ${run.head_sha}`,
    "",
    "This closes because the issue tracks master's state in one suite, not the landing of a particular fix. A fix can land and the next run can still be red, and master can go green on a commit that is not the fix; this follows master's state either way. If the suite goes red again, a new issue opens with the commit that went red.",
  ].join("\n");
}

// What a manual dispatch has to be refused for. The dispatch reads the run from
// the API and reports that run's own conclusion, so this is not the only check -
// it is the check that stops a dispatch inventing an alert for a run that passed,
// for a suite this watcher does not cover, or for a branch it does not cover.
function dispatchProblem(run, input) {
  if (!run || !run.name) {
    return "the run could not be read from the API";
  }
  if (run.status !== "completed" || run.conclusion === "success") {
    return `run finished ${run.status}/${run.conclusion}; this alert is only for a completed run that is not a success`;
  }
  if (String(run.conclusion) !== String(input.conclusion)) {
    return `run concluded "${run.conclusion}", not "${input.conclusion}"`;
  }
  if (!WATCHED_WORKFLOWS.includes(run.name) || run.head_branch !== "master" || run.event !== "push") {
    return `run is "${run.name}" on "${run.head_branch}" for a "${run.event}" event, not one of ${WATCHED_WORKFLOWS.join(" / ")} on master from a push`;
  }
  return null;
}

// The whole workflow body, as a function. It lives here rather than in the YAML
// so a spec can drive it against a fake client and assert on what happened - which
// issue was created, which was commented on, which was closed - instead of grepping
// the workflow text for the spelling of those actions. A grep cannot tell
// `issues.find((issue) => issue.title === title)` from the label lookup it was
// supposed to replace, and the interleaving case below cannot be written at all
// without a store to look at afterwards.
//
// It returns what it did, so the spec asserts on the outcome rather than on log
// lines: { action, created, commented, closed }.
async function runAlert({ github, context, core }) {
  const owner = context.repo.owner;
  const repo = context.repo.repo;
  const out = { action: "none", reason: "", created: [], commented: [], closed: [] };

  const labelExists = async (name) => {
    try {
      await github.rest.issues.getLabel({ owner, repo, name });
      return true;
    } catch (error) {
      if (error && error.status === 404) return false;
      throw error;
    }
  };

  const openIssuesWithLabels = async (labels) => {
    const response = await github.rest.issues.listForRepo({
      owner,
      repo,
      state: "open",
      labels: labels.join(","),
      per_page: 100,
    });
    return response.data.filter((issue) => !issue.pull_request);
  };

  const manual = context.eventName === "workflow_dispatch";
  let run;
  if (manual) {
    const input = context.payload.inputs || {};
    const runId = Number(input.run_id);
    if (!Number.isInteger(runId) || runId <= 0) {
      core.setFailed(`run_id "${input.run_id}" is not a run id`);
      return out;
    }
    const response = await github.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
    run = response.data;
    // The dispatch must not be able to invent an alert for a run that passed, for
    // a run whose real outcome is not what was passed, or for a suite this watcher
    // does not cover: the run's own conclusion is the only one that is reported.
    const problem = dispatchProblem(run, input);
    if (problem) {
      core.setFailed(problem);
      return out;
    }
  } else {
    run = context.payload.workflow_run;
  }

  const decision = decisionFor(run);
  const resolution = resolutionFor(run);

  if (decision.alert) {
    const labels = labelsFor(run);
    // The label is how a later run finds this issue again, so it has to exist
    // before the issue does: a create carrying an unknown label drops it
    // silently, and the issue would then be invisible to the close.
    for (const name of labels) {
      if (await labelExists(name)) continue;
      await github.rest.issues.createLabel({
        owner,
        repo,
        name,
        color: "b60205",
        description: "opened by the master flows alert; closed by it when master is green",
      });
    }
    const existing = (await openIssuesWithLabels(labels))[0];
    if (existing) {
      await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: existing.number,
        body: bodyFor(run, { manual, repeat: true }),
      });
      out.action = "commented";
      out.commented.push(existing.number);
      out.reason = decision.reason;
      core.info(`commented on #${existing.number}: ${decision.reason}, and it is already open for this suite`);
    } else {
      const created = await github.rest.issues.create({
        owner,
        repo,
        title: titleFor(run),
        body: bodyFor(run, { manual }),
        labels,
      });
      out.action = "opened";
      out.created.push(created.data.number);
      out.reason = decision.reason;
      core.info(`opened #${created.data.number}: ${decision.reason}`);
    }
  }

  if (resolution.resolve) {
    const labels = labelsFor(run);
    let headSha = null;
    try {
      const head = await github.rest.repos.getBranch({ owner, repo, branch: "master" });
      headSha = (head.data && head.data.commit && head.data.commit.sha) || null;
    } catch (error) {
      core.warning(`master's head could not be read, so nothing is closed on this run: ${error.message}`);
    }
    const applies = resolutionApplies(resolution, run, headSha);
    out.reason = applies.reason;
    if (!applies.apply) {
      core.info(`not closing anything: ${applies.reason}`);
      return out;
    }
    if (!(await labelExists(labels[0]))) {
      // Silence here is the failure this whole change is about: if the label is
      // ever deleted, GitHub removes it from every issue that carried it, and this
      // path would then find nothing and report a green run forever.
      core.warning(
        `the "${labels[0]}" label does not exist, so no open alert issue can be found. It is created when an alert opens an issue, so this is expected until the first red master run of this suite. If it was deleted, every open alert issue lost its only marker and this close path can no longer find them.`
      );
      return out;
    }
    const alerts = await openIssuesWithLabels(labels);
    if (alerts.length === 0) {
      core.info(`nothing to close: ${applies.reason}`);
      return out;
    }
    for (const issue of alerts) {
      await github.rest.issues.createComment({
        owner,
        repo,
        issue_number: issue.number,
        body: resolvedBodyFor(run),
      });
      await github.rest.issues.update({
        owner,
        repo,
        issue_number: issue.number,
        state: "closed",
        state_reason: "completed",
      });
      out.closed.push(issue.number);
      out.action = "closed";
      core.info(`closed #${issue.number}: ${applies.reason}`);
    }
    return out;
  }

  if (!decision.alert) {
    out.reason = decision.reason;
    core.info(`no alert: ${decision.reason}`);
  }
  return out;
}

module.exports = {
  SUITES,
  WATCHED_WORKFLOWS,
  ALERT_LABEL,
  slugFor,
  labelsFor,
  decisionFor,
  resolutionFor,
  resolutionApplies,
  titleFor,
  bodyFor,
  resolvedBodyFor,
  dispatchProblem,
  runAlert,
};

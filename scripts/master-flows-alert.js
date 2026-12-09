// What the master alert has to notice, and what an unfinished run leaves
// unproven. The keys are workflow names, not job ids: both gating workflows name
// their only job in a way that collided, so a job id could not tell the two
// suites apart, and on 2026-12-09 every piece of evidence that cited "the flows
// check" was ambiguous because of it.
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
  if (options.manual) {
    lines.push(
      `**This issue came from a manual dispatch of this workflow, not from a run finishing.** It was fired to prove the alert path can write an issue; the run below really did finish \`${run.conclusion}\`.`
    );
  }
  lines.push(
    `The \`${run.name}\` run on master for \`${run.head_sha}\` finished **${run.conclusion}**, so this commit has no finished run of that suite: ${suite.proves} were not confirmed.`,
    "",
    `- run: ${run.html_url}`,
    `- event: \`${run.event}\`, branch \`${run.head_branch}\`, attempt ${run.run_attempt}`,
    `- commit: ${run.head_sha}`,
    "",
    "A cancelled run is not a failure and not a pass. Both gating suites key their push concurrency group by the commit sha, so a newer push to master cannot cancel this run: a cancelled run was cancelled from the run page or lost its runner. Re-run it from the run page, or push a follow-up commit, so this sha gets a finished run."
  );
  return lines.join("\n");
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

module.exports = {
  SUITES,
  WATCHED_WORKFLOWS,
  decisionFor,
  titleFor,
  bodyFor,
  dispatchProblem,
};

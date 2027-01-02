// What a head still owes, as opposed to what has reported on it.
//
// The check-runs list on a pull answers "what has reported". It cannot answer "what is owed", and the
// three ways a workflow can be owed all look the same there - absent:
//
//   - no run was ever created for the head;
//   - a run was created and no job ever started in it;
//   - a run was created and the workflow's own scope job decided there was nothing to do.
//
// On 27 Dec a reader looked at that absence on `bf882dbd` and concluded the lane would never report,
// citing a `paths:` filter that neither e2e.yml nor ui-e2e.yml has. The lane existed and was queued.
// One call to this script would have answered it.
//
// So this reads the workflow-runs endpoint, which does say a run exists, and the run's jobs, which say
// whether anything started and what the scope job decided. Four states, named rather than collapsed:
//
//   no-run      no run exists for this head - nothing has been created yet
//   no-jobs     a run exists and no job has started in it
//   pending     a run exists, jobs exist, and it has not finished
//   completed   it finished; `conclusion` says how, and `scope` says what the scope job decided
//
// This is a read, not a gate: a head pushed ten seconds ago legitimately has no runs, so a caller that
// wants a gate has to decide what age it will accept. The script's own exit code says whether the read
// happened (0) or could not (2), never whether the answer was good.

const fs = require("node:fs");
const path = require("node:path");
const yaml = require("js-yaml");

// A workflow can report on a pull when one of its triggers is a pull request event. `workflow_dispatch`
// alone does not, and neither does a push to master: those are not owed to a pull, and listing them
// would put a permanent "no-run" line under every head.
const PULL_TRIGGERS = ["pull_request", "pull_request_target"];

// The activity types that fire on a head's own lifecycle. A run of one of these is what a head owes.
// A workflow that listens only for `edited` - a body edit, which happens to a pull and not to a head -
// is not owed to any head, and listing it would put the same permanent "no-run" line under every one
// that the rule above exists to avoid. Read from the document rather than kept as a list of files, so
// a workflow added tomorrow is judged by its trigger like every other.
const HEAD_TYPES = ["opened", "synchronize", "reopened"];

const owedByPull = (document) => {
  const on = document?.on ?? document?.true;
  if (typeof on === "string") return PULL_TRIGGERS.includes(on);
  if (Array.isArray(on)) return on.map(String).some((trigger) => PULL_TRIGGERS.includes(trigger));
  if (!on || typeof on !== "object") return false;
  return PULL_TRIGGERS.some((trigger) => {
    if (!(trigger in on)) return false;
    const types = on[trigger] && typeof on[trigger] === "object" ? on[trigger].types : null;
    // No `types` means the default three, which are the lifecycle ones.
    if (!Array.isArray(types) || types.length === 0) return true;
    return types.map(String).some((type) => HEAD_TYPES.includes(type));
  });
};

const triggersOf = (document) => {
  const on = document?.on ?? document?.true;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on && typeof on === "object") return Object.keys(on);
  return [];
};

// The scope job is the one job in a workflow whose id or name says "scope": e2e.yml's `e2e-scope` and
// ui-e2e.yml's `ui-scope`. Read from the workflow rather than from a list here, so a third one added
// tomorrow is found instead of being reported as a workflow with no scope job.
const scopeJobOf = (document) => {
  const jobs = document?.jobs ?? {};
  for (const [id, job] of Object.entries(jobs)) {
    const name = typeof job?.name === "string" ? job.name : "";
    if (/scope/i.test(id) || /scope/i.test(name)) return { id, name: name || id };
  }
  return null;
};

const workflowsForPull = (dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((entry) => /\.ya?ml$/.test(entry))
    .sort()
    .flatMap((entry) => {
      const file = path.join(dir, entry);
      let document;
      try {
        document = yaml.load(fs.readFileSync(file, "utf8"));
      } catch (error) {
        // A workflow that does not parse is reported by name with the reason, not skipped: a file this
        // read could not understand is a hole in the answer, and a silent one is the shape this whole
        // script exists to remove.
        return [{ file: entry, name: entry, unreadable: String(error?.message ?? error) }];
      }
      if (!owedByPull(document)) return [];
      return [
        {
          file: entry,
          // The run's `path` is the workflow file, and its `name` is this field - both are matched,
          // because a renamed workflow keeps its path and a renamed file keeps its name.
          name: typeof document?.name === "string" ? document.name : entry,
          scopeJob: scopeJobOf(document),
        },
      ];
    });
};

const NO_RUN = "no-run";
const NO_JOBS = "no-jobs";
const PENDING = "pending";
const COMPLETED = "completed";

// `runs` is the workflow-runs payload's `workflow_runs`, `jobsByRun` maps a run id to the run's jobs.
const stateOf = (workflow, runs, jobsByRun) => {
  // Path or name, never `workflow_id`: that field is not on the workflow document, so comparing it
  // would match every run whose own `workflow_id` is also undefined - which is every run, which made
  // all five workflows report the same run the first time this ran.
  const run = runs.find(
    (candidate) =>
      candidate?.path === `.github/workflows/${workflow.file}` || candidate?.name === workflow.name,
  );
  if (!run) return { state: NO_RUN, runId: null, status: null, conclusion: null, scope: null };

  const jobs = jobsByRun[String(run.id)] ?? [];
  const scopeJob = workflow.scopeJob
    ? jobs.find((job) => job?.name === workflow.scopeJob.name || job?.name === workflow.scopeJob.id)
    : null;
  const scope = scopeJob
    ? { name: scopeJob.name, status: scopeJob.status ?? null, conclusion: scopeJob.conclusion ?? null }
    : null;

  if (jobs.length === 0) return { state: NO_JOBS, runId: run.id, status: run.status ?? null, conclusion: run.conclusion ?? null, scope };
  // `completed` is the API's word for "it will not change again". A run that has jobs and is not
  // completed is pending whatever its status says (queued, in_progress, waiting, requested).
  if (run.status !== "completed") return { state: PENDING, runId: run.id, status: run.status ?? null, conclusion: null, scope };
  return { state: COMPLETED, runId: run.id, status: run.status, conclusion: run.conclusion ?? null, scope };
};

const owedChecks = ({ head, workflows, runs, jobsByRun }) => {
  const forHead = (runs ?? []).filter((run) => !head || run?.head_sha === head);
  return workflows.map((workflow) => {
    if (workflow.unreadable) {
      return { workflow: workflow.name, file: workflow.file, state: "unreadable", why: workflow.unreadable, runId: null, status: null, conclusion: null, scope: null };
    }
    return { workflow: workflow.name, file: workflow.file, ...stateOf(workflow, forHead, jobsByRun ?? {}) };
  });
};

// One line per workflow. The scope job is printed only where the workflow has one and a run exists:
// "scope=skipped" next to "completed/success" is the sentence a reader needs, because the run's own
// conclusion does not carry it.
const line = (entry) => {
  if (entry.state === "unreadable") return `${entry.workflow}  ${entry.state}  ${entry.why}`;
  const scope = entry.scope ? `  scope=${entry.scope.conclusion ?? entry.scope.status ?? "unknown"}` : "";
  const conclusion = entry.conclusion ? `/${entry.conclusion}` : "";
  const run = entry.runId ? `  run ${entry.runId}` : "";
  return `${entry.workflow}  ${entry.state}  ${entry.status ?? "-"}${conclusion}${scope}${run}`;
};

module.exports = { owedChecks, workflowsForPull, stateOf, line, NO_RUN, NO_JOBS, PENDING, COMPLETED };

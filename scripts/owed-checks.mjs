#!/usr/bin/env node
// What a head still owes, as opposed to what has reported on it.
//
//   GITHUB_TOKEN=... node scripts/owed-checks.mjs <head>
//   node scripts/owed-checks.mjs <head> --runs-file runs.json --jobs-file jobs.json [--workflows-dir d]
//
// The second form needs no token and no network: with the two payloads given, the API is not read at
// all. It exists so a case can run this script end to end, because the wiring - which endpoint, which
// run, which job - is the part a library case cannot see.
//
// Why it exists: the check-runs list on a pull answers "what has reported" and cannot answer "what is
// owed". A run never created, a run created with no job started, and a run whose scope job skipped the
// suite are one absence in that list. On 27 Dec a reader saw that absence on `bf882dbd` and concluded
// the lane would never report, citing a `paths:` filter that neither e2e.yml nor ui-e2e.yml has: the
// lane existed and was queued. The workflow-runs endpoint says a run exists, and the run's jobs say
// whether anything started and what the scope job decided.
//
// The rules live in scripts/lib/owed-checks.js so a case can drive them without a token; the states and
// what each means are in that file's header. Four states, named rather than collapsed:
// no-run, no-jobs, pending, completed.
//
// Exit 0 when the read happened, whatever it found - this is a read, not a gate, and a head pushed ten
// seconds ago legitimately owes every workflow. Exit 2 when the read could not happen: no token, an
// HTTP error, a file that is not there, or no head given. A read that could not happen is never a pass.

import { readFileSync } from "node:fs";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { owedChecks, workflowsForPull, line } = require("./lib/owed-checks.js");

const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1];
};
const flag = (name) => args.includes(name);

const head = args.find((arg, index) => !arg.startsWith("--") && !(index > 0 && args[index - 1].startsWith("--")));
const repo = value("--repo") ?? "Zeyusss/Bingo";
const runsFile = value("--runs-file");
const jobsFile = value("--jobs-file");
const workflowsDir = value("--workflows-dir") ?? ".github/workflows";
const json = flag("--json");
const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";

const stop = (code, message) => {
  console.error(`owed-checks: ${message}`);
  process.exit(code);
};

const readJson = (file, what) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return stop(2, `could not read the ${what} at ${file}: ${error.message}`);
  }
};

const get = async (pathname) => {
  const response = await fetch(`https://api.github.com${pathname}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "owed-checks",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok) stop(2, `GitHub answered ${response.status} for ${pathname}${response.status === 403 || response.status === 401 ? " - set GITHUB_TOKEN" : ""}`);
  return response.json();
};

const main = async () => {
  if (!head) stop(2, "no head given. Usage: node scripts/owed-checks.mjs <head> [--repo owner/name] [--runs-file f --jobs-file f]");

  const workflows = workflowsForPull(workflowsDir);
  if (workflows.length === 0) stop(2, `read no workflow that triggers on a pull request under ${workflowsDir}`);

  let runs;
  let jobsByRun = {};
  if (runsFile) {
    const payload = readJson(runsFile, "runs");
    runs = Array.isArray(payload) ? payload : (payload.workflow_runs ?? []);
    // The jobs payload is either one object keyed by run id or the API's own shape for a single run.
    if (jobsFile) {
      const jobsPayload = readJson(jobsFile, "jobs");
      jobsByRun = jobsPayload.jobs_by_run ?? jobsPayload;
    }
  } else {
    if (!token) stop(2, "no GITHUB_TOKEN (or GH_TOKEN) and no --runs-file: the read would be unauthenticated and rate-limited, which is not the same as an answer");
    const payload = await get(`/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(head)}&per_page=100`);
    runs = payload.workflow_runs ?? [];
    // Jobs are read per run, and only for the runs that can report on a pull: the runs endpoint is
    // already filtered by head, and a run of a workflow that is not owed to a pull has no line here.
    for (const run of runs) {
      const wanted = workflows.some((workflow) => run.path === `.github/workflows/${workflow.file}` || run.name === workflow.name);
      if (!wanted) continue;
      const jobs = await get(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`);
      jobsByRun[String(run.id)] = jobs.jobs ?? [];
    }
  }

  const entries = owedChecks({ head, workflows, runs, jobsByRun });
  if (json) {
    console.log(JSON.stringify({ head, workflows: entries }, null, 2));
  } else {
    console.log(`${entries.length} workflow(s) can report on a pull, for ${head}:`);
    for (const entry of entries) console.log(`  ${line(entry)}`);
    const counts = entries.reduce((total, entry) => ({ ...total, [entry.state]: (total[entry.state] ?? 0) + 1 }), {});
    console.log(
      `  ${Object.entries(counts).map(([state, count]) => `${state} ${count}`).join(", ")}` +
        " - no-run and no-jobs are different facts, and neither says the workflow will not report",
    );
  }
  process.exit(0);
};

main().catch((error) => stop(2, `the read failed: ${error?.message ?? error}`));

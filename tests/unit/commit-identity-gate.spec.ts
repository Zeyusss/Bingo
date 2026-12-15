// The identity rule is only a rule if a commit that breaks it is refused before it lands, so
// this spec holds the two halves that make that true: the check is in the pipeline, in a job of
// its own, on the event that lands; and the range it reads there is the event's own, not the
// default a person runs before a push. Red is not a wall - the merge protocol is what refuses a
// landing, and a bad commit that lands anyway shows up as a red master run - so nothing here
// claims a merge was prevented.
//
// Every case is a way the gate was absent on 2026-12-13, when 67b69abe landed on master
// with a subject carrying no PR number: nothing under .github/ named the script, and on a
// fast-forward landing the default range is empty and an empty range passes. The pull-request
// case is the other direction - the default range there is worse than empty, it refuses a
// clean head because the merge ref's committer is GitHub - so a gate wired up with the
// default would have been turned off again within a day.
//
// The real ci.yml is read here, not only fixtures: delete the job from the workflow and the
// first two cases fail, which is the point of them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const ROOT = path.join(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/check-commit-identity.js");
const CI_WORKFLOW = path.join(ROOT, ".github/workflows/ci.yml");

const NAME = "Zeyad  Ali";
const EMAIL = "dght839@gmail.com";
const GITHUB = { name: "GitHub", email: "noreply@github.com" };
const ZERO_SHA = "0000000000000000000000000000000000000000";

type Person = { name: string; email: string };

// The job's own block of the workflow, from its header to the next job header, so a case
// about "its own job" reads that job and not the file. A `- name:` six spaces in belongs to
// a job; two spaces is the next job.
function jobBlock(workflow: string, job: string): string {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === `  ${job}:`);
  if (start === -1) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}[A-Za-z][\w-]*:\s*$/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

function pushBranches(workflow: string): string[] {
  const lines = workflow.split("\n");
  const on = lines.findIndex((line) => line === "on:");
  const push = lines.findIndex((line, index) => index > on && on !== -1 && line === "  push:");
  if (push === -1) return [];
  const branches: string[] = [];
  for (let index = push + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^ {2}[A-Za-z]/.test(line)) break;
    const item = /^\s+-\s*'?"?([^'"\s]+)'?"?\s*$/.exec(line);
    if (item) branches.push(item[1]);
  }
  return branches;
}

// A machine's git config is not part of the measurement: /etc/gitconfig on these boxes says
// `Instinct Agent`, and a fixture that inherited it would be testing that file. Dates are
// fixed so a failure reads the same twice.
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2026-12-13T00:00:00+0200",
    GIT_COMMITTER_DATE: "2026-12-13T00:00:00+0200",
    ...extra,
  };
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", env: env() }).trim();
}

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-identity-"));
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.name", NAME);
  git(dir, "config", "user.email", EMAIL);
  return dir;
}

function commit(dir: string, subject: string, options: { author?: Person; committer?: Person; body?: string } = {}): string {
  const author = options.author ?? { name: NAME, email: EMAIL };
  const committer = options.committer ?? author;
  const args = ["commit", "--quiet", "--allow-empty", "-m", subject];
  if (options.body) args.push("-m", options.body);
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: env({
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: committer.name,
      GIT_COMMITTER_EMAIL: committer.email,
    }),
  });
  return git(dir, "rev-parse", "HEAD");
}

// A commit object built by hand, because the thing being reproduced is the committer GitHub
// writes on a merge ref - the machine config cannot produce it.
function commitAs(dir: string, person: Person, message: string, parents: string[]): string {
  const tree = git(dir, "rev-parse", `${parents[0]}^{tree}`);
  const args = ["commit-tree", tree];
  for (const parent of parents) args.push("-p", parent);
  args.push("-m", message);
  const sha = execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: env({
      GIT_AUTHOR_NAME: person.name,
      GIT_AUTHOR_EMAIL: person.email,
      GIT_COMMITTER_NAME: person.name,
      GIT_COMMITTER_EMAIL: person.email,
    }),
  }).trim();
  git(dir, "checkout", "--quiet", "--detach", sha);
  return sha;
}

type Run = { status: number; stdout: string; stderr: string };

function check(dir: string, args: string[], event: Record<string, string> = {}): Run {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: dir,
    encoding: "utf8",
    // Cleared rather than left alone: this suite also runs on a runner, where GITHUB_* name
    // the real event, and a case about a pull request would then be measuring the push that
    // started it.
    env: env({ GITHUB_EVENT_NAME: "", GITHUB_EVENT_BEFORE: "", GITHUB_SHA: "", ...event }),
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("the identity gate in the pipeline", () => {
  const workflow = fs.readFileSync(CI_WORKFLOW, "utf8");

  it("is a job of its own that runs the check on the event's range", () => {
    const block = jobBlock(workflow, "identity");
    expect(block).not.toBe("");
    expect(block).toMatch(/node scripts\/check-commit-identity\.js --ci/);
    // History is what a merge base is computed from, so a shallow checkout cannot resolve
    // the range this job exists to read.
    expect(block).toMatch(/fetch-depth: 0/);
  });

  it("captures its refusal where the annotator can read it", () => {
    const block = jobBlock(workflow, "identity");
    expect(block).toMatch(/id: identity/);
    expect(block).toContain("node scripts/check-commit-identity.js --ci 2>&1 | tee /tmp/ci-logs/identity.log");
    // tee would otherwise hand back its own status, so a refused commit would read clean.
    expect(block).toContain("set -o pipefail");
  });

  it("names the refusal on the run page when it fails", () => {
    // Not the proof: only a real run shows GitHub rendering an annotation, and that is the
    // branch run this change asks for. This is the pin that stops a later edit dropping the tee
    // or the step, which would put the page back to the bare exit code this exists to remove.
    const block = jobBlock(workflow, "identity");
    expect(block).toMatch(/- name: Name the refusal/);
    expect(block).toContain("if: failure()");
    expect(block).toContain("steps.identity.outcome");
    expect(block).toContain("--log /tmp/ci-logs/identity.log --flavour identity");
  });

  it("is not a step in main, where a failing earlier step would keep it from running", () => {
    // The argument that moved typecheck into its own job: main reaches a step only after
    // npm ci, prisma generate, a redis install, the unit suite and lint, so a head that
    // fails any of those would leave its identity status unknown rather than clean.
    expect(jobBlock(workflow, "main")).not.toBe("");
    expect(jobBlock(workflow, "main")).not.toMatch(/check-commit-identity/);
  });

  it("runs on the push that lands, not only on a pull request", () => {
    // A pull request is where a head is reviewed; master only moves on the push. A gate that
    // ran on the pull request alone would leave the landing itself unread, which is the event
    // that put 67b69abe on master.
    expect(pushBranches(workflow)).toEqual(expect.arrayContaining(["master", "merge/**"]));
  });

  it("reads a job block, so the case above can see the job go", () => {
    // The premise of the cases above, measured: the scanner reads a job block and nothing else,
    // so a deleted job reads as empty rather than as a string still sitting in a comment. What
    // reds on a deletion is the first case, not this one.
    const deleted = workflow.replace(jobBlock(workflow, "identity"), "");
    expect(jobBlock(deleted, "identity")).toBe("");
    expect(jobBlock(deleted, "typecheck")).not.toBe("");
  });
});

describe("the check refuses a commit that is not the user's", () => {
  it("passes a commit that carries the identity and its PR number", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "Land the rule that a subject carries its number (#2)");
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("refuses the machine as committer, which is what a replay produces", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut replayed on a box whose git config is the box's (#2)", {
      committer: { name: "Instinct Agent", email: "agent@instinct.com" },
    });
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("committer is");
  });

  it("shows the space that went missing, not only that the identity is wrong", () => {
    // `git am` collapses the two spaces in the name to one, and `git log` still reads as two at
    // a glance, so a lane concludes the gate is wrong rather than the commit. Both sides are
    // printed with the spaces escaped, and a difference that is only whitespace says so.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut whose author lost a space (#2)", { author: { name: "Zeyad Ali", email: EMAIL } });
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('author is "Zeyad\\x20Ali <dght839@gmail.com>"');
    expect(run.stderr).toContain('must be "Zeyad\\x20\\x20Ali <dght839@gmail.com>"');
    expect(run.stderr).toContain("differ only in whitespace");
  });

  it("refuses a subject with no PR number", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "Hand back a refund a chargeback closed, when the dispute is won");
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("does not end in (#<pr number>)");
  });

  it("refuses a co-authored-by trailer", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A change with an author line (#2)", { body: "Co-authored-by: someone <someone@example.com>" });
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("co-authored-by");
  });
});

describe("--ci reads the range the event owns", () => {
  // A pull request as a runner sees it: the head fetched by ref, and HEAD on the merge ref
  // GitHub built, whose committer is GitHub.
  function pullRequest() {
    const dir = repo();
    const base = commit(dir, "The base the pull request is measured from (#1)");
    const cut = commit(dir, "Land the check on the range a pull request adds (#2)");
    git(dir, "update-ref", "refs/remotes/origin/master", base);
    git(dir, "update-ref", "refs/remotes/origin/pr-base", base);
    git(dir, "update-ref", "refs/remotes/origin/pr-head", cut);
    commitAs(dir, GITHUB, "Merge 2 into 1", [base, cut]);
    return { dir, base, cut };
  }

  it("reads the pull request's own commits, and says which range it read", () => {
    const { dir, base, cut } = pullRequest();
    const run = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "pull_request" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`${base}..${cut}`);
    expect(run.stdout).toContain("1 commit(s)");
  });

  it("does not refuse a clean head over the merge ref GitHub stamped", () => {
    // The default range is origin/master..HEAD, and on this fixture it fails - which is why a
    // gate wired up with the default would have refused every clean pull request and been
    // removed. Both halves are measured so the case cannot pass by the fixture being clean.
    const { dir } = pullRequest();
    const byDefault = check(dir, []);
    expect(byDefault.status).toBe(1);
    expect(byDefault.stderr).toContain("committer is");
    expect(check(dir, ["--ci"], { GITHUB_EVENT_NAME: "pull_request" }).status).toBe(0);
  });

  it("reads what a fast-forward landing added, where origin/master..HEAD is empty", () => {
    // 67b69abe's shape: master already points at the commit, the subject carries no number,
    // and the default range is empty - which prints ok. The event's before..after is the only
    // range that contains the commit that landed.
    const dir = repo();
    const before = commit(dir, "A commit that was already on master (#10)");
    const landed = commit(dir, "Hand back a refund a chargeback closed, when the dispute is won");
    git(dir, "update-ref", "refs/remotes/origin/master", landed);

    const byDefault = check(dir, []);
    expect(byDefault.status).toBe(0);
    expect(byDefault.stdout).toContain("nothing in origin/master..HEAD");

    const run = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: before, GITHUB_SHA: landed });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("does not end in (#<pr number>)");
  });

  it("measures a push that created merge/pr-<n> from the merge base with master", () => {
    // `before` is all zeros for a branch this push created, so the range has to be the cut's
    // own commits. A fallback that read origin/master..HEAD instead would read nothing here.
    const dir = repo();
    const base = commit(dir, "master's tip when the cut was made (#11)");
    git(dir, "update-ref", "refs/remotes/origin/master", base);
    const cut = commit(dir, "A cut on a branch this push creates (#12)");
    const clean = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: ZERO_SHA, GITHUB_SHA: cut });
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain(`${base}..${cut}`);

    const dirty = commit(dir, "A cut with no number on a branch this push creates");
    const refused = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: ZERO_SHA, GITHUB_SHA: dirty });
    expect(refused.status).toBe(1);
  });

  it("refuses to read an empty range as clean", () => {
    // Measured on a real event: a push that creates master, where `before` is all zeros and the
    // merge base with master is the tip, printed "nothing in <sha>..<sha>, ok" and exited 0. That
    // is a gate reporting clean on a range it never read, which is the sentence its own header
    // says exit 2 exists for.
    const dir = repo();
    const only = commit(dir, "The first commit on master (#1)");
    git(dir, "update-ref", "refs/remotes/origin/master", only);

    const created = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: ZERO_SHA, GITHUB_SHA: only });
    expect(created.status).toBe(2);
    expect(created.stderr).toContain("measured nothing");

    // A pull request whose head is already in its base adds no commit to judge either.
    git(dir, "update-ref", "refs/remotes/origin/pr-base", only);
    git(dir, "update-ref", "refs/remotes/origin/pr-head", only);
    expect(check(dir, ["--ci"], { GITHUB_EVENT_NAME: "pull_request" }).status).toBe(2);

    // The same range before a push is a lane with nothing to send, and that stays a pass - the
    // two modes answer differently on purpose, so neither can drift into the other.
    const beforeAPush = check(dir, [`${only}..${only}`]);
    expect(beforeAPush.status).toBe(0);
    expect(beforeAPush.stdout).toContain("nothing in");
  });

  it("refuses to guess at an event whose range it does not know", () => {
    // workflow_dispatch and schedule have no range. Reading the default there would be a gate
    // that passes by reading nothing, which is the failure this whole job exists to remove.
    const dir = repo();
    commit(dir, "A commit (#1)");
    const run = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "workflow_dispatch" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("workflow_dispatch");
  });

  it("fails when the refs the workflow fetches are not there", () => {
    // A fetch that did not run is a missing range, not a clean one.
    const dir = repo();
    commit(dir, "A commit (#1)");
    const run = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "pull_request" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("cannot resolve the range");
  });
});

describe("the range a count rests on", () => {
  // A remote-tracking ref is a cache. The defect these cases pin: a lane rebased onto current
  // master on a box whose origin/master was sixteen commits old counted those sixteen as its
  // own and was told "17 commit(s) ok" with nothing in the output to check it against, and an
  // independent reviewer was briefed to read an eighteen-commit sequence that did not exist.
  //
  // The tree: a bare origin, a lane with one commit of its own rebased onto current master, and
  // the lane's origin/master rolled back to where it stood before the rebase's fetch.
  function staleLane(): { dir: string; stale: string; head: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "commit-identity-stale-"));
    const origin = path.join(root, "origin.git");
    fs.mkdirSync(origin);
    git(origin, "init", "--quiet", "--bare");

    const seed = path.join(root, "seed");
    execFileSync("git", ["clone", "--quiet", origin, seed], { encoding: "utf8", env: env() });
    git(seed, "config", "user.name", NAME);
    git(seed, "config", "user.email", EMAIL);
    git(seed, "checkout", "--quiet", "-b", "master");
    commit(seed, "The base (#1)");
    git(seed, "push", "--quiet", "origin", "master");

    const lane = path.join(root, "lane");
    execFileSync("git", ["clone", "--quiet", origin, lane], { encoding: "utf8", env: env() });
    git(lane, "config", "user.name", NAME);
    git(lane, "config", "user.email", EMAIL);
    const stale = git(lane, "rev-parse", "origin/master");
    commit(lane, "One commit on the lane (#2)");

    for (let index = 1; index <= 16; index += 1) commit(seed, `Landed elsewhere ${index} (#${10 + index})`);
    git(seed, "push", "--quiet", "origin", "master");

    git(lane, "fetch", "--quiet", "origin");
    git(lane, "rebase", "--quiet", "origin/master");
    // The rebase's fetch moved the ref; put it back where it stood before, which is the state
    // a box is in when it has not fetched since the branch was cut.
    git(lane, "update-ref", "refs/remotes/origin/master", stale);
    return { dir: lane, stale, head: git(lane, "rev-parse", "HEAD") };
  }

  it("fetches the base before counting, and says the ref had moved", () => {
    const { dir, stale } = staleLane();
    const run = check(dir, []);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("moved");
    expect(run.stdout).toContain(stale.slice(0, 8));
    // The branch's own commit, not the sixteen that landed on master.
    expect(run.stdout).toContain("1 commit(s) in origin/master..HEAD ok");
  });

  it("counts against the ref as it stands when told not to fetch, and prints which commit it is", () => {
    const { dir, stale } = staleLane();
    const run = check(dir, ["--no-fetch"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("as it stands");
    expect(run.stdout).toContain(stale.slice(0, 8));
    // The wrong number is still printed, and now it carries the evidence of why it is wrong.
    expect(run.stdout).toContain("17 commit(s)");
  });

  it("says the base may be stale when the fetch cannot run, rather than refusing", () => {
    const { dir, stale } = staleLane();
    git(dir, "remote", "rename", "origin", "gone");
    git(dir, "update-ref", "refs/remotes/origin/master", stale);
    const run = check(dir, []);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("could not fetch");
    expect(run.stdout).toContain("may be stale");
    expect(run.stdout).toContain(stale.slice(0, 8));
  });

  it("refuses when the base ref cannot be resolved at all", () => {
    // No ref and no fetch is a range that measures nothing, and that is exit 2 rather than a
    // count against nothing.
    const dir = repo();
    commit(dir, "A commit (#1)");
    const run = check(dir, []);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("cannot be resolved");
  });
});

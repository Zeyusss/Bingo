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

function repo(options: { origin?: boolean } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "commit-identity-"));
  const dir = path.join(root, "lane");
  fs.mkdirSync(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.name", NAME);
  git(dir, "config", "user.email", EMAIL);
  if (options.origin !== false) git(dir, "remote", "add", "origin", seedOrigin(root));
  return dir;
}

// The numbers a case may name. Generous on purpose: the number in a fixture's subject is not
// what most of these cases are about, so the origin carries every number they use and the
// existence rule stays out of their way.
const PULL_NUMBERS = Array.from({ length: 40 }, (_, index) => index + 1);

// A lane's origin: a bare repository carrying `refs/pull/<n>/head`, which is the ref GitHub keeps
// for every pull it has opened, including after the branch is deleted. A fixture without one is
// a fixture where every subject's number names nothing, which is the state the existence case
// below is about rather than the state the other cases should be judged in.
function seedOrigin(root: string): string {
  const origin = path.join(root, "origin.git");
  fs.mkdirSync(origin);
  git(origin, "init", "--quiet", "--bare");
  const seed = path.join(root, "seed");
  execFileSync("git", ["clone", "--quiet", origin, seed], { encoding: "utf8", env: env() });
  git(seed, "config", "user.name", NAME);
  git(seed, "config", "user.email", EMAIL);
  git(seed, "checkout", "--quiet", "-b", "master");
  commit(seed, "A pull's head (#1)");
  git(seed, "push", "--quiet", "origin", "master", ...PULL_NUMBERS.map((number) => `HEAD:refs/pull/${number}/head`));
  return origin;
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

// The pulls a lane's origin carries, brought up to the lane's tip before the gate runs. A pull's
// head is the tip of its branch, so the commits this lane has made are the commits that pull adds -
// which is the fact membership asks about, and the reason a fixture whose refs pointed anywhere
// else would measure the wrong thing. A case that needs a pull NOT to contain a commit publishes
// that pull itself and passes `publish: false`.
function publishPulls(dir: string): void {
  try {
    git(dir, "push", "--quiet", "--force", "origin", ...PULL_NUMBERS.map((number) => `HEAD:refs/pull/${number}/head`));
  } catch {
    // A fixture without an origin is a fixture about something else, and the gate reports that.
  }
}

// A `git` that answers everything except `merge-base`, which it fails with 128 - git being unable
// to answer, not the answer "not an ancestor". A case about a gate that cannot check needs a git
// that cannot check, and no repository state makes `merge-base` fail on objects it just read.
function gitThatCannotAnswer(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-identity-git-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shim = path.join(dir, "git");
  fs.writeFileSync(
    shim,
    `#!/bin/sh\ncase "$*" in *merge-base*) echo "fatal: unable to read tree object" >&2; exit 128;; esac\nexec "${real}" "$@"\n`,
  );
  fs.chmodSync(shim, 0o755);
  return dir;
}

// The same shim with nothing on stderr: git failing without saying why. No repository state makes
// that happen - a git that cannot answer prints something - so the case about the wrapper's
// sentence needs a git that exits with a status and an empty stderr.
function gitThatFailsSilently(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commit-identity-quiet-git-"));
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shim = path.join(dir, "git");
  fs.writeFileSync(shim, `#!/bin/sh\ncase "$*" in *merge-base*) exit 128;; esac\nexec "${real}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return dir;
}

function check(
  dir: string,
  args: string[],
  event: Record<string, string> = {},
  payload?: unknown,
  options: { publish?: boolean } = {},
): Run {
  if (options.publish !== false) publishPulls(dir);
  const extra: Record<string, string> = { ...event };
  if (payload === undefined) {
    extra.GITHUB_EVENT_PATH = "";
  } else {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "commit-identity-event-")), "event.json");
    fs.writeFileSync(file, JSON.stringify(payload));
    extra.GITHUB_EVENT_PATH = file;
  }
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: dir,
    encoding: "utf8",
    // Cleared rather than left alone: this suite also runs on a runner, where GITHUB_* name
    // the real event, and a case about a pull request would then be measuring the push that
    // started it.
    env: env({ GITHUB_EVENT_NAME: "", GITHUB_EVENT_BEFORE: "", GITHUB_SHA: "", ...extra }),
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

  it("hands the range to the next step as a value, not a sentence to re-parse", () => {
    // The interface between the two steps, pinned. The identity step publishes the range it
    // measured and the step that needs it reads the output; a `sed` over the log is the fallback
    // and not the path a green run takes, because the wording of a line written for a person is
    // not a contract and a change to it must not red a pull that measured correctly.
    const block = jobBlock(workflow, "identity");
    expect(block).toContain("steps.identity.outputs.range");
    expect(block).toContain("--identity-log /tmp/ci-logs/identity.log");
    expect(block).not.toMatch(/sed -n /);
  });

  it("lifts the range from the summary the identity step prints", () => {
    const { rangeFromIdentityLog } = require("../../scripts/lib/identity-range");
    const range = `${"a".repeat(40)}..${"b".repeat(40)}`;
    const lifted = rangeFromIdentityLog(
      `check-commit-identity: 1 commit(s) in ${range} ok, counted against aaaaaaaa`,
    );
    expect(lifted.range).toBe(range);
  });

  it("refuses a log whose last line is a refusal, naming the line it read", () => {
    // The reachable case, and the one the old reader got wrong in the worst direction: the identity
    // step exits 1, so the log holds a refusal and no summary, and the step after it reported "the
    // identity step reported no range, so this measured nothing" over a log that said exactly what
    // failed. A parse failure must not be reported in the voice of a measurement failure.
    const { rangeFromIdentityLog } = require("../../scripts/lib/identity-range");
    const range = `${"a".repeat(40)}..${"b".repeat(40)}`;
    const refused = `check-commit-identity: 1 of 1 commit(s) in ${range} refused, counted against aaaaaaaa`;
    expect(rangeFromIdentityLog(refused).range).toBe("");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-range-"));
    const log = path.join(dir, "identity.log");
    fs.writeFileSync(log, `${refused}\n`);
    const result = spawnSync(process.execPath, [path.join(ROOT, "scripts/check-attribution-names.js"), "--identity-log", log], {
      encoding: "utf8",
      env: env(),
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no range in");
    expect(result.stderr).toContain("refused, counted against");
    expect(result.stderr).not.toContain("measured nothing");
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

  it("says in its own header which exit code is which", () => {
    // Two codes, two sentences: 1 is a refusal and 2 is "could not check". Both fail the job, so
    // the number is not a severity - it is what tells a reader of the run whether the commits
    // were judged or the gate never looked. The header above the job is where that is stated, and
    // an edit that collapses the two back into one number is the change this pins.
    const lines = workflow.split("\n");
    const start = lines.findIndex((line) => line === "  identity:");
    expect(start).toBeGreaterThan(0);
    const header: string[] = [];
    for (let index = start - 1; index >= 0; index -= 1) {
      if (!/^ {2}#/.test(lines[index])) break;
      header.unshift(lines[index]);
    }
    const text = header.join("\n");
    expect(text).toMatch(/1 is "checked, and the commits failed"/);
    expect(text).toMatch(/2 is "could not check"/);
    expect(text).toContain("prints git's own error text");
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

describe("the number in a subject is checked against a pull, not only against a shape", () => {
  // The defect: the gate read `(#<digits>)` and nothing else. A lane that could not find its pull
  // number wrote a plausible one instead, and two subjects on this lane carried a number that
  // named no pull in the repository - the gate passed both, and what caught them was a person
  // reading the titles. So the number is now held against the pull the range belongs to, and
  // against the pulls the repository has.
  it("refuses a number that is not the pull the range belongs to", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut that names its neighbour (#3)");

    // The same commit, under the number it actually carries: clean. Without this half the case
    // would pass on a gate that refused every number.
    const asItsOwn = check(dir, ["--pull", "3", `${base}..HEAD`]);
    expect(asItsOwn.stderr).toBe("");
    expect(asItsOwn.status).toBe(0);

    const asNeighbour = check(dir, ["--pull", "2", `${base}..HEAD`]);
    expect(asNeighbour.status).toBe(1);
    expect(asNeighbour.stderr).toContain("subject names pull #3, and this range is pull #2");
  });

  it("refuses a number that names no pull in the repository", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut whose number was made up (#999)");
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("this repository has no pull #999");
  });

  it("refuses rather than passing when it cannot read the pull refs at all", () => {
    // No origin to ask. A gate that cannot check the number is not a gate that found it clean,
    // and the shape check alone is what let the made-up numbers through.
    const dir = repo({ origin: false });
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut with a number nobody can check (#2)");
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("cannot read the pull refs from origin");
  });

  it("prints git's own words when the pull refs cannot be read, not the command it ran", () => {
    // execFileSync's message opens with "Command failed: git ls-remote ...", so a gate that kept
    // that message's first line printed the argv and dropped what git said. The line a reader
    // needs is git's: "does not appear to be a git repository" is the difference between a ref
    // that is missing, a network that is down and a credential that expired, and the gate knew
    // it before this printed it.
    const dir = repo({ origin: false });
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut with a number nobody can check (#2)");
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("does not appear to be a git repository");
    expect(run.stderr).toContain("Could not read from remote repository");
    expect(run.stderr).not.toContain("Command failed:");
  });

  it("prints the fetch's own words when the base cannot be fetched", () => {
    // The same defect on the fetch the default range refreshes first: the failure was reported as
    // "Command failed: git fetch --quiet --no-tags origin master", which names the command and not
    // the reason. The reason is what a lane reads before deciding whether its ref is stale or its
    // remote is wrong.
    const dir = repo({ origin: false });
    commit(dir, "The base (#1)");
    const run = check(dir, []);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("cannot be resolved and could not be fetched");
    expect(run.stderr).toContain("Could not read from remote repository");
    expect(run.stderr).not.toContain("Command failed:");
  });
});

describe("a number that names a pull is not a commit that belongs to it", () => {
  // The defect: `refs/pull/<n>/head` existing was read as the number being real, and a number is
  // real to a reader only if the commit in front of them is one the pull adds. A lane wrote (#2137)
  // into a subject before its own pull existed; #2137 was another lane's open pull, the ref was
  // there, and the gate passed a commit that pull has never contained. Membership is the fact that
  // separates the two, and `git merge-base --is-ancestor` is what answers it.
  it("refuses a commit the named pull does not contain, though its ref is there", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut that borrowed a number (#7)");
    // The pull exists and the ref is there - but its head is the base, so the cut is not one of
    // the commits that pull adds. Published here rather than by the fixture, which puts every pull
    // at the lane's tip.
    git(dir, "push", "--quiet", "--force", "origin", `${base}:refs/pull/7/head`);

    const run = check(dir, [], {}, undefined, { publish: false });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("subject names pull #7");
    expect(run.stderr).toContain("is not one of its commits");
    // Existence is not what refused it: a case that passed on that refusal would not measure
    // membership at all.
    expect(run.stderr).not.toContain("this repository has no pull #7");
  });

  // The rewrite: what a rebase-merge lands. #2139's own landing is the measurement - 4bd5ae36 on
  // master and 50a48da0 at refs/pull/2139/head are one patch-id and neither is an ancestor of the
  // other - so a gate that asks only ancestry refuses every landing this repository makes.
  it("passes a landing that is a rewrite of the pull's own commit, which no ancestor test can see", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    // A commit with a real diff: an empty one has no patch-id, and this case is about content.
    fs.writeFileSync(path.join(dir, "cut.txt"), "the pull's change\n");
    git(dir, "add", "cut.txt");
    const cut = commit(dir, "A cut with content (#7)");
    git(dir, "push", "--quiet", "--force", "origin", `${cut}:refs/pull/7/head`);
    // The same change, rewritten: same tree and parent, a new committer date, so a new sha and the
    // same patch-id. This is what a rebase-merge puts on master.
    execFileSync("git", ["checkout", "--quiet", cut], { cwd: dir, encoding: "utf8", env: env() });
    execFileSync("git", ["commit", "--quiet", "--amend", "--no-edit"], {
      cwd: dir,
      encoding: "utf8",
      env: env({ GIT_COMMITTER_DATE: "2026-12-19T00:00:00Z", GIT_AUTHOR_DATE: "2026-12-19T00:00:00Z" }),
    });
    const rewritten = git(dir, "rev-parse", "HEAD");
    expect(rewritten).not.toBe(cut);

    const run = check(dir, [`${base}..${rewritten}`], {}, undefined, { publish: false });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("still refuses a borrowed number when the content is not the pull's", () => {
    // The other half of the rewrite case, and the reason membership is not loosened to "a number
    // this pull also uses": the commit's patch matches nothing the pull adds, so it is refused
    // even though the pull exists and its ref is there.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    fs.writeFileSync(path.join(dir, "pull.txt"), "what the pull adds\n");
    git(dir, "add", "pull.txt");
    const pullHead = commit(dir, "The pull's own cut (#7)");
    git(dir, "push", "--quiet", "--force", "origin", `${pullHead}:refs/pull/7/head`);
    fs.writeFileSync(path.join(dir, "other.txt"), "something else entirely\n");
    git(dir, "add", "other.txt");
    commit(dir, "A cut that borrowed a number (#7)");

    const run = check(dir, [`${base}..HEAD`], {}, undefined, { publish: false });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("subject names pull #7");
    expect(run.stderr).toContain("is not one of its commits");
  });

  // The shape #2756 landed in, and the reason the patch-id comparison was replaced: a landing whose
  // changed lines are the pull's, in a file whose neighbours moved on master first. `git patch-id`
  // hashes the context lines too, so the landed commit's id differs from the pull's even though
  // every changed line is identical - and the gate read that as "the pull has never contained it".
  it("passes a landing whose neighbours moved on master, which a patch-id cannot recognise", () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "cut.txt"), "1\n2\n3\n4\n5\n6\n");
    git(dir, "add", "cut.txt");
    commit(dir, "The base (#1)");
    git(dir, "checkout", "--quiet", "-b", "cut");
    fs.writeFileSync(path.join(dir, "cut.txt"), "1\n2\n3\nCUT\n5\n6\n");
    git(dir, "add", "cut.txt");
    const cut = commit(dir, "A cut that moves one line (#7)");
    git(dir, "push", "--quiet", "--force", "origin", `${cut}:refs/pull/7/head`);
    // Master edits a line inside the cut's hunk context - line 2, three lines above the change, so
    // the two edits merge cleanly while the hunk's context differs. That is the shape a rebase-merge
    // produces after someone else has touched the same file.
    git(dir, "checkout", "--quiet", "main");
    fs.writeFileSync(path.join(dir, "cut.txt"), "1\nMINE\n3\n4\n5\n6\n");
    git(dir, "add", "cut.txt");
    const landingBase = commit(dir, "Someone else's line, first (#8)");
    execFileSync("git", ["cherry-pick", cut], { cwd: dir, encoding: "utf8", env: env() });
    const landed = git(dir, "rev-parse", "HEAD");

    const patchId = (args: string[]) =>
      execFileSync("sh", ["-c", `git ${args.join(" ")} | git patch-id --stable | cut -d' ' -f1`], {
        cwd: dir,
        encoding: "utf8",
        env: env(),
      }).trim();
    // Stated rather than assumed: the instrument this case exists for disagrees here.
    expect(patchId(["show", "--no-color", "--format=", cut])).not.toBe(patchId(["show", "--no-color", "--format=", landed]));

    const run = check(dir, [`${landingBase}..${landed}`], {}, undefined, { publish: false });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  // The other half, made sharper than the different-file case above: the same file, a different
  // line. If the new comparison ever loosened to "the pull touches this file", this is what would
  // catch it.
  it("still refuses a commit whose changed lines differ from the pull's in the same file", () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "cut.txt"), "a\nb\nc\n");
    git(dir, "add", "cut.txt");
    const base = commit(dir, "The base (#1)");
    git(dir, "checkout", "--quiet", "-b", "pull");
    fs.writeFileSync(path.join(dir, "cut.txt"), "a\nb\nPULL\n");
    git(dir, "add", "cut.txt");
    const pullHead = commit(dir, "The pull's own change (#7)");
    git(dir, "push", "--quiet", "--force", "origin", `${pullHead}:refs/pull/7/head`);
    git(dir, "checkout", "--quiet", "main");
    fs.writeFileSync(path.join(dir, "cut.txt"), "LANDED\nb\nc\n");
    git(dir, "add", "cut.txt");
    commit(dir, "A cut that borrowed a number (#7)");

    const run = check(dir, [`${base}..HEAD`], {}, undefined, { publish: false });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("subject names pull #7");
    expect(run.stderr).toContain("is not one of its commits");
  });

  // The parser itself, because the defect it had was invisible through the check: the header skip
  // was by prefix, so a content line beginning `++` rendered as `+++...` and was dropped. A diff
  // adding that line and a diff adding nothing parsed to the same thing, so two different patches
  // compared equal - the false accept a membership test must never make.
  it("keeps a content line that begins with the header's own prefix", () => {
    const source = fs.readFileSync(SCRIPT, "utf8");
    const body = /function changedLinesOfPatch\([\s\S]*?\n}\n/.exec(source);
    expect(body).not.toBeNull();
    const changedLinesOfPatch = new Function(`${body![0]}; return changedLinesOfPatch;`)() as (
      text: string,
    ) => Map<string, string[]>;

    const addsAPlusLine =
      "diff --git a/f.txt b/f.txt\nindex 1111111..2222222 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1,2 @@\n a\n+++extra\n";
    const addsNothing = "diff --git a/f.txt b/f.txt\nindex 1111111..1111111 100644\n";

    expect([...changedLinesOfPatch(addsAPlusLine).get("f.txt")!]).toEqual(["+++extra"]);
    // The header of a file with no hunks contributes nothing, which is the other half: the parser
    // must not invent a changed line, and must not swallow the one above.
    expect([...(changedLinesOfPatch(addsNothing).get("f.txt") ?? [])]).toEqual([]);
  });

  // A pull with two commits, landed as one of them. This is the shape that makes the per-commit
  // loop load-bearing: the landed commit is the pull's second commit, and the pull's whole diff is
  // both commits together, so only the loop can recognise it.
  it("recognises a landing that is one commit of a pull with several", () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "cut.txt"), "one\ntwo\n");
    git(dir, "add", "cut.txt");
    const base = commit(dir, "The base (#1)");
    git(dir, "checkout", "--quiet", "-b", "pull");
    fs.writeFileSync(path.join(dir, "cut.txt"), "ONE\ntwo\n");
    git(dir, "add", "cut.txt");
    commit(dir, "The pull's first part (#7)");
    fs.writeFileSync(path.join(dir, "cut.txt"), "ONE\nTWO\n");
    git(dir, "add", "cut.txt");
    const pullHead = commit(dir, "The pull's second part (#7)");
    git(dir, "push", "--quiet", "--force", "origin", `${pullHead}:refs/pull/7/head`);
    // The landing carries the pull's second commit only, rewritten onto the base.
    git(dir, "checkout", "--quiet", "main");
    fs.writeFileSync(path.join(dir, "cut.txt"), "one\nTWO\n");
    git(dir, "add", "cut.txt");
    const landed = commit(dir, "The pull's second part (#7)");

    const run = check(dir, [`${base}..${landed}`], {}, undefined, { publish: false });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  // A squash landing: one commit carrying every commit the pull had, so no single commit of the
  // pull matches it and only the whole-diff comparison can recognise it. Without this case the
  // fallback can be deleted and the suite stays green.
  it("recognises a squash landing, where no single commit of the pull matches", () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "cut.txt"), "one\ntwo\n");
    git(dir, "add", "cut.txt");
    const base = commit(dir, "The base (#1)");
    git(dir, "checkout", "--quiet", "-b", "pull");
    fs.writeFileSync(path.join(dir, "cut.txt"), "ONE\ntwo\n");
    git(dir, "add", "cut.txt");
    commit(dir, "The pull's first part (#7)");
    fs.writeFileSync(path.join(dir, "cut.txt"), "ONE\nTWO\n");
    git(dir, "add", "cut.txt");
    const pullHead = commit(dir, "The pull's second part (#7)");
    git(dir, "push", "--quiet", "--force", "origin", `${pullHead}:refs/pull/7/head`);
    git(dir, "checkout", "--quiet", "main");
    fs.writeFileSync(path.join(dir, "cut.txt"), "ONE\nTWO\n");
    git(dir, "add", "cut.txt");
    const landed = commit(dir, "The whole pull, squashed (#7)");

    const run = check(dir, [`${base}..${landed}`], {}, undefined, { publish: false });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("passes the same commit when the pull's head contains it", () => {
    // The other half, so the case above cannot pass on a gate that refuses every commit: same
    // subject, same commit, and the only thing that changed is where pull #7's head points.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut that borrowed a number (#7)");
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  it("exits 2 when git cannot answer the membership question, rather than blaming the commit", () => {
    // `merge-base --is-ancestor` exits 1 for "not an ancestor" and 128 when git cannot answer at
    // all. Reading every throw as not-contained turned a git that could not answer into a refusal
    // naming the commit, which sends whoever reads it looking for a mistake that is not there.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut that borrowed a number (#7)");
    // The shape that would be refused if git could answer: the ref is there and the commit is not
    // in it. What this case measures is that git's failure is not reported as that refusal.
    git(dir, "push", "--quiet", "--force", "origin", `${base}:refs/pull/7/head`);
    const shim = gitThatCannotAnswer();
    const run = check(dir, [`${base}..HEAD`], { PATH: `${shim}:${process.env.PATH || ""}` }, undefined, {
      publish: false,
    });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("could not read whether");
    expect(run.stderr).toContain("is in pull #7");
    expect(run.stderr).toContain("unable to read tree object");
    // The two answers must not be confusable: a membership refusal here would be the gate
    // blaming the commit for git's failure.
    expect(run.stderr).not.toContain("is not one of its commits");
  });

  it("does not put the wrapper's sentence under git's name when git said nothing", () => {
    // git failing with an empty stderr leaves execFileSync's own "Command failed: git ..." as the
    // only text there is. Printed under "git said:" that is a claim git never made, and the one
    // thing this message exists for is telling a reader who said what. So the fallback is labelled
    // as the wrapper's, and the wrapper is named.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut that borrowed a number (#7)");
    git(dir, "push", "--quiet", "--force", "origin", `${base}:refs/pull/7/head`);
    const shim = gitThatFailsSilently();
    const run = check(dir, [`${base}..HEAD`], { PATH: `${shim}:${process.env.PATH || ""}` }, undefined, {
      publish: false,
    });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain("could not read whether");
    expect(run.stderr).toContain("git said nothing; the wrapper reported: Command failed: git merge-base");
    expect(run.stderr).not.toContain("git said: Command failed");
  });

  it("prints the count with the base it was counted against on the same line", () => {
    // "3 of 4 commit(s) refused" is the same sentence whatever the range held, and the base sat on
    // a line above that a reader had to scroll back to - or, on a landing whose range comes from
    // the event, was never printed. The count and its base travel together.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut with no number on it");
    const run = check(dir, [`${base}..HEAD`]);
    expect(run.status).toBe(1);
    const line = run.stderr.split("\n").find((text) => text.includes("commit(s) in")) || "";
    expect(line).toContain("1 of 1 commit(s)");
    expect(line).toContain("refused");
    expect(line).toContain("counted against");
    expect(line).toContain(base.slice(0, 8));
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

  // The payload a runner writes for a pull request: the number is what the gate has to hold every
  // subject in the range against, so it is part of the event as much as the range is.
  const pullPayload = { pull_request: { number: 2 } };

  it("reads the pull request's own commits, and says which range it read", () => {
    const { dir, base, cut } = pullRequest();
    const run = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "pull_request" }, pullPayload);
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
    expect(check(dir, ["--ci"], { GITHUB_EVENT_NAME: "pull_request" }, pullPayload).status).toBe(0);
  });

  it("reads what a fast-forward landing added, where origin/master..HEAD is empty", () => {
    // 67b69abe's shape: master already points at the commit, the subject carries no number,
    // and the default range is empty - which prints ok. The event's before..after is the only
    // range that contains the commit that landed.
    const dir = repo({ origin: false });
    const before = commit(dir, "A commit that was already on master (#10)");
    const landed = commit(dir, "Hand back a refund a chargeback closed, when the dispute is won");
    git(dir, "update-ref", "refs/remotes/origin/master", landed);

    const byDefault = check(dir, []);
    expect(byDefault.status).toBe(0);
    expect(byDefault.stdout).toContain("nothing in origin/master..HEAD");

    // The landing push is the one event that judges its whole range, and the payload's ref is
    // what says so - a push to master may land several pulls at once, so none of its commits is
    // "already landed" from this gate's point of view.
    const run = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: before, GITHUB_SHA: landed },
      { ref: "refs/heads/master" },
    );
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
    const clean = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: ZERO_SHA, GITHUB_SHA: cut },
      { ref: "refs/heads/merge/pr-12" },
    );
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain(`${base}..${cut}`);

    const dirty = commit(dir, "A cut with no number on a branch this push creates");
    const refused = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: ZERO_SHA, GITHUB_SHA: dirty },
      { ref: "refs/heads/merge/pr-12" },
    );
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

    const created = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: ZERO_SHA, GITHUB_SHA: only },
      { ref: "refs/heads/master" },
    );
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

  it("refuses a pull request whose payload names no pull, rather than checking only the shape", () => {
    // A runner always sets GITHUB_EVENT_PATH, so this is the state where the event arrived
    // without its payload: no number to hold the subjects against, which is exactly the gap the
    // shape check left open. It exits 2 rather than judging the reference by its brackets.
    const { dir } = pullRequest();
    const run = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "pull_request" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("cannot tell which pull this range belongs to");
  });

  it("judges the commits a rebase push introduces, not master's own", () => {
    // The refusal this replaced: the range a force-push reports is before..after, and after a
    // rebase `after` carries master's commits that landed since the branch's old tip. Judging the
    // whole range refused two of master's own subjects on every rebase push, and a lane cannot
    // amend a commit that is already landed. Their numbers name nothing here on purpose.
    const dir = repo();
    const oldTip = commit(dir, "A cut on the branch as it stood (#40)");
    commit(dir, "Something that landed while the branch waited (#900)");
    const landedTwo = commit(dir, "Something else that landed (#901)");
    git(dir, "update-ref", "refs/remotes/origin/master", landedTwo);
    const replayed = commit(dir, "A cut on the branch as it stood (#40)");

    const run = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: oldTip, GITHUB_SHA: replayed },
      { ref: "refs/heads/merge/pr-40" },
    );
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    // The pull comes from the ref this push moved, which is the only thing on a push that names it.
    expect(run.stdout).toContain("this range is pull #40 (the pushed ref refs/heads/merge/pr-40)");
    expect(run.stdout).toContain("2 of the 3 commit(s) in this range are already on master");
    expect(run.stdout).toContain("1 commit(s) in");

    // The same replay naming a pull that exists but is not this one: refused by the equality arm,
    // which is the arm that carries the weight now.
    const wrong = commit(dir, "A cut on the branch as it stood (#39)");
    const refused = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: replayed, GITHUB_SHA: wrong },
      { ref: "refs/heads/merge/pr-40" },
    );
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("subject names pull #39, and this range is pull #40");
  });

  it("checks existence on a landing push, which names no single pull", () => {
    // A push to master may land several pulls at once, so there is no one number to hold the
    // subjects against. The gate says so and checks that each number names a pull that exists,
    // rather than exiting 2 - a gate that blocked every landing because it could not name the
    // pull would be worse than the defect it fixes.
    const dir = repo();
    const before = commit(dir, "Already on master (#39)");
    const landed = commit(dir, "A landing that names nothing real (#900)");
    git(dir, "update-ref", "refs/remotes/origin/master", landed);

    const run = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: before, GITHUB_SHA: landed },
      { ref: "refs/heads/master" },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("a landing push names no single pull");
    expect(run.stderr).toContain("this repository has no pull #900");

    // The same landing carrying a number that does exist is clean, so the case cannot pass on a
    // gate that refuses every landing.
    const fine = commit(dir, "A landing that names a real pull (#40)");
    git(dir, "update-ref", "refs/remotes/origin/master", fine);
    const clean = check(
      dir,
      ["--ci"],
      { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: landed, GITHUB_SHA: fine },
      { ref: "refs/heads/master" },
    );
    expect(clean.stderr).toBe("");
    expect(clean.status).toBe(0);
  });

  it("refuses a push whose payload names no ref, rather than finding nothing to judge", () => {
    // The hole this closes: on a landing the workflow has already fetched master, so every commit
    // in the range is an ancestor of it and the filter sets them all aside. The ref is the only
    // thing that says "this is the landing, judge it whole", so an unreadable payload must refuse
    // rather than print that there is nothing here - which is a false sentence about the push the
    // gate exists for. The runner always writes that file; this is the broken-environment path.
    const dir = repo();
    const before = commit(dir, "Already on master (#39)");
    const landed = commit(dir, "A landing that would go unjudged (#900)");
    git(dir, "update-ref", "refs/remotes/origin/master", landed);
    const run = check(dir, ["--ci"], { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_BEFORE: before, GITHUB_SHA: landed });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("cannot read the ref this push moved");
    expect(run.stdout).not.toContain("nothing here to judge");
  });

  it("prints the remedy for the problem it found, not the identity one for every refusal", () => {
    // An amend that sets both identity fields cannot change a number, so attaching it to a number
    // refusal told a lane to run a command that could not fix what was refused.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A cut that names a number nobody has (#900)");
    const numberOnly = check(dir, ["--pull", "900", `${base}..HEAD`]);
    expect(numberOnly.status).toBe(1);
    expect(numberOnly.stderr).toContain("this repository has no pull #900");
    expect(numberOnly.stderr).toContain("putting the pull's own in the subject");
    expect(numberOnly.stderr).not.toContain("GIT_AUTHOR_NAME");

    const other = repo();
    const otherBase = commit(other, "The base (#1)");
    commit(other, "A cut replayed on a box whose git config is the box's (#2)", {
      committer: { name: "Instinct Agent", email: "agent@instinct.com" },
    });
    const identityOnly = check(other, [`${otherBase}..HEAD`]);
    expect(identityOnly.status).toBe(1);
    expect(identityOnly.stderr).toContain("GIT_AUTHOR_NAME");
    expect(identityOnly.stderr).not.toContain("putting the pull's own in the subject");
  });

  it("skips master's own commits in a local range too, and says it did", () => {
    // The answer must not depend on how the gate was invoked: an explicit range over commits that
    // have landed is the same question as a rebase push that brought them in. Refusing them here
    // is what the first cut did, and a lane cannot amend a commit that is already master's.
    const dir = repo();
    const first = commit(dir, "The first commit on master (#1)");
    commit(dir, "Something that landed with a number nobody has (#900)");
    commit(dir, "Something else that landed with a number nobody has (#901)");
    git(dir, "update-ref", "refs/remotes/origin/master", "HEAD");

    const run = check(dir, [`${first}..HEAD`]);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("already on master, so this run does not answer for them");
    expect(run.stdout).toContain("nothing in this range is this run's to judge");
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
  function staleLane(): { dir: string; stale: string; origin: string; head: string } {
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
    git(seed, "push", "--quiet", "origin", "master", ...PULL_NUMBERS.map((number) => `HEAD:refs/pull/${number}/head`));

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
    return { dir: lane, stale, origin, head: git(lane, "rev-parse", "HEAD") };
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
    // The remote is reachable but the branch it is asked for is not: that is a fetch that cannot
    // run, which is the case this has always been about. Renaming the remote away would also take
    // the pull refs with it, and a box that cannot read those is a different answer (exit 2).
    const { dir, stale, origin } = staleLane();
    git(origin, "update-ref", "-d", "refs/heads/master");
    git(dir, "update-ref", "refs/remotes/origin/master", stale);
    const run = check(dir, []);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("could not fetch");
    expect(run.stdout).toContain("may be stale");
    expect(run.stdout).toContain(stale.slice(0, 8));
  });

  it("refuses when the base ref cannot be resolved at all", () => {
    // No ref and no fetch is a range that measures nothing, and that is exit 2 rather than a
    // count against nothing. No origin either, which is the box this case has always been about.
    const dir = repo({ origin: false });
    commit(dir, "A commit (#1)");
    const run = check(dir, []);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("cannot be resolved");
  });
});

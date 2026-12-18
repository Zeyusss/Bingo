// The attribution gate, both directions.
//
// This rule used to live only in the landing lane's sandbox, as one unanchored case-insensitive
// alternation, and it refused accurate technical prose: a sentence about "a cursor the server
// closed under it" and the class name cursor-pointer both had to be reworded to land. The record
// ended up less precise than the code it described, which is the cost this file is about.
//
// The half that matters as much as the refusals is the passes: a case that only proves a real
// attribution is caught would let the ban be deleted without anything noticing, and a case that
// only proves the database word passes would let it over-match again. So every rule below has a
// sentence a person would actually write here on the passing side, and a real attribution on the
// refusing side.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "check-attribution-names.js");
const NAME = "Zeyad  Ali";
const EMAIL = "dght839@gmail.com";

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2026-12-16T00:00:00+0200",
    GIT_COMMITTER_DATE: "2026-12-16T00:00:00+0200",
    // Cleared rather than inherited: this suite also runs on a runner, where GITHUB_EVENT_PATH
    // names the real pull request. The identity half reads that payload to learn which pull a range
    // belongs to, so a fixture commit numbered (#600) would be judged against #2029 and refused -
    // a case about a word in a message, failing because of the pull request the suite is running
    // under. Measured by setting GITHUB_EVENT_PATH to a pull request's payload: without this the
    // technical-word case reds, with it the file is green either way.
    GITHUB_EVENT_PATH: "",
    GITHUB_EVENT_NAME: "",
    GITHUB_EVENT_BEFORE: "",
    GITHUB_SHA: "",
    ...extra,
  };
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", env: env() }).trim();
}

// A lane's repo, with the origin a lane has. The identity half this file delegates to asks origin
// for `refs/pull/<n>/head` and exits 2 when it cannot read them - the arm that says "could not
// check" rather than "found a problem". Only the cases whose subject carries a number reach that
// read; the rest stop earlier, at a subject with no number or at a range that cannot be read. So
// the origin is here for the cases that need it, and measured by flipping this default to no
// origin: two of the 22 cases go red, and they are the two whose subjects carry a number.
function repo(options: { origin?: boolean } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "attribution-names-"));
  const dir = path.join(root, "lane");
  fs.mkdirSync(dir);
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.name", NAME);
  git(dir, "config", "user.email", EMAIL);
  if (options.origin !== false) git(dir, "remote", "add", "origin", seedOrigin(root));
  return dir;
}

// The numbers a case may name, seeded so the existence arm stays out of the way of cases about
// attribution.
const PULL_NUMBERS = [...Array.from({ length: 40 }, (_, index) => index + 1), 600];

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

function commit(dir: string, subject: string, body?: string): string {
  const args = ["commit", "--quiet", "--allow-empty", "-m", subject];
  if (body) args.push("-m", body);
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: env({ GIT_AUTHOR_NAME: NAME, GIT_AUTHOR_EMAIL: EMAIL, GIT_COMMITTER_NAME: NAME, GIT_COMMITTER_EMAIL: EMAIL }),
  });
  return git(dir, "rev-parse", "HEAD");
}

type Run = { status: number; stderr: string };

// The pulls the origin carries, brought up to the lane's tip before the identity half reads them.
// A pull's head is the tip of its branch, so the commits this lane has made are the commits that
// pull adds - which is what membership asks. A fixture whose refs pointed anywhere else would be a
// pull that does not contain the commit its number names, and the identity half would refuse a
// commit this file's cases are not about.
function publishPulls(dir: string): void {
  try {
    git(dir, "push", "--quiet", "--force", "origin", ...PULL_NUMBERS.map((number) => `HEAD:refs/pull/${number}/head`));
  } catch {
    // A fixture with no origin is a fixture about something else; the gate reports that itself.
  }
}

function run(dir: string, args: string[]): Run {
  publishPulls(dir);
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: "utf8", env: env() });
  return { status: result.status ?? -1, stderr: result.stderr ?? "" };
}

const field = (dir: string, label: string, text: string) => run(dir, ["--field", label, "--file", write(dir, text)]);

function write(dir: string, text: string): string {
  const file = path.join(dir, `field-${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(file, text);
  return file;
}

describe("accurate technical prose passes", () => {
  // Each of these is a sentence this repository would actually carry. The first two are the ones
  // that were refused and reworded before this gate was tracked.
  it("passes a sentence about a database cursor", () => {
    const dir = repo();
    const result = field(
      dir,
      "pr-body",
      "The report pages by _id, because the rows came back on a cursor the server closed under it.",
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("passes the pointer class by name", () => {
    const dir = repo();
    const result = field(dir, "commit message", "The spec asserted the class cursor-pointer against an empty string.");
    expect(result.status).toBe(0);
  });

  it("passes the words assistant, agent and bot in product prose", () => {
    const dir = repo();
    const result = field(
      dir,
      "pr-body",
      "The assistant answers from the case history, the agent that runs the sweep logs its own failures, and the bot that pages the queue does the same.",
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("passes a sentence that starts with the technical word", () => {
    const dir = repo();
    const result = field(dir, "pr-body", "Cursor rows are paged in batches of a hundred, then the tail is read.");
    expect(result.status).toBe(0);
  });

  it("passes those nouns with an ordinary verb after them", () => {
    const dir = repo();
    const result = field(
      dir,
      "pr-body",
      "The agent retries three times, the assistant renders the queue, and the bot pages on a timer.",
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("passes a sentence about the editor's own caret", () => {
    const dir = repo();
    const result = field(dir, "review 1", "The editor cursor moves to the end of the line after the write.");
    expect(result.status).toBe(0);
  });
});

describe("a real attribution is refused, and the refusal names the field", () => {
  it("refuses a tool name in the pull-request title", () => {
    const dir = repo();
    const result = field(dir, "pr-title", "Generated with Claude");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NAME GATE FAIL [pr-title]");
    expect(result.stderr).toContain("Claude");
  });

  it("refuses a claim that something else wrote it, whatever noun follows", () => {
    const dir = repo();
    const result = field(dir, "review 2", "This was written by an AI assistant overnight.");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NAME GATE FAIL [review 2]");
  });

  it("refuses the attributive form, which has no 'by' to hold onto", () => {
    // This passed the gate before the shape was added, and it is the form a lane is most likely to
    // write: the noun hyphen-joined to the participle, with no "by" anywhere in the sentence.
    const dir = repo();
    const result = field(dir, "commit message", "The AI-generated copy is stale after the rename.");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NAME GATE FAIL");
  });

  it("refuses the subject-first form, which has no 'by' either", () => {
    const dir = repo();
    const result = field(dir, "pr-body", "AI wrote the summary and a person checked it.");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NAME GATE FAIL");
  });

  it("refuses both forms for the nouns that are never product vocabulary here", () => {
    // The boundary, not the rule: these four nouns credit a tool in either shape, and none of them
    // is a word this product uses for one of its own parts.
    const dir = repo();
    for (const text of [
      "an ai-generated fixture",
      "the model produced the table",
      "llm wrote the changelog",
      "the tool created the file",
    ]) {
      const result = field(dir, "review 2", text);
      expect({ text, status: result.status }).toEqual({ text, status: 1 });
    }
  });

  it("passes both forms for the nouns this product uses for its own parts", () => {
    // The same two shapes, the nouns this repository's components are called. These describe what
    // those components do here; refusing them is what makes a lane reword accurate prose.
    const dir = repo();
    for (const text of [
      "an agent-generated fixture",
      "the sweep agent created the reconciliation row",
      "the bot created the ledger row for the order",
      "the assistant authored the note",
    ]) {
      const result = field(dir, "review 2", text);
      expect({ text, status: result.status }).toEqual({ text, status: 0 });
    }
  });

  it("refuses the editor's name in its own context", () => {
    const dir = repo();
    const result = field(dir, "comment 1", "The rules were set up in Cursor IDE beside the editor.");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cursor");
  });

  it("refuses a co-authored-by trailer in a body the identity gate never sees", () => {
    const dir = repo();
    const result = field(dir, "pr-body", "Co-authored-by: someone <someone@example.com>");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("co-authored-by");
  });

  it("refuses the robot emoji", () => {
    const dir = repo();
    const result = field(dir, "commit message", "Land the sweep \u{1F916}");
    expect(result.status).toBe(1);
  });
});

describe("the commit half", () => {
  it("refuses a commit message that credits a model", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "Written with Claude (#2)");
    const result = run(dir, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("NAME GATE FAIL [commit message ");
  });

  it("reports a could-not-check from the identity gate as unreadable, not as a finding", () => {
    // The identity gate exits 2 when it cannot read the pull refs from origin - it says so in its
    // own usage block, and it is the arm that must not be reported as a refusal. This file used to
    // classify that by matching the sentence, so a message it had not been taught fell through to
    // "NAME GATE FAIL [commit identity]" and named a number nobody had checked. The code is the
    // contract, so the case pins the code: no origin here, so the gate cannot check.
    const dir = repo({ origin: false });
    const base = commit(dir, "The base (#1)");
    commit(dir, "chat: page a thread by cursor so a message cannot be skipped (#600)", "The rows come back on a cursor the server closes under it.");
    const result = run(dir, ["--range", `${base}..HEAD`]);
    expect(result.stderr).toContain("cannot read the pull refs from origin");
    expect(result.stderr).not.toContain("NAME GATE FAIL");
    expect(result.status).toBe(2);
  });

  it("passes a commit whose message uses the technical word", () => {
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "chat: page a thread by cursor so a message cannot be skipped (#600)", "The rows come back on a cursor the server closes under it.");
    const result = run(dir, ["--range", `${base}..HEAD`]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("delegates the identity half, so a refusal is worded once", () => {
    // The identity gate already refuses a wrong author, a wrong committer and a subject with no PR
    // number. This one does not re-implement any of that: it calls it, and its message reaches the
    // caller.
    const dir = repo();
    const base = commit(dir, "The base (#1)");
    commit(dir, "A subject with no pull-request number");
    const result = run(dir, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("commit identity");
    expect(result.stderr).toContain("(#<pr number>)");
  });

  it("exits 2 when it cannot read the range, rather than passing", () => {
    const dir = repo();
    commit(dir, "The base (#1)");
    const result = run(dir, ["--range", "no-such-ref..HEAD"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("cannot read the range");
  });
});

describe("it is a gate an author can read", () => {
  it("is tracked in the repository, not only in a lane's sandbox", () => {
    expect(fs.existsSync(SCRIPT)).toBe(true);
    const tracked = execFileSync("git", ["ls-files", "scripts/check-attribution-names.js"], {
      cwd: ROOT,
      encoding: "utf8",
    }).trim();
    expect(tracked).toBe("scripts/check-attribution-names.js");
  });

  it("carries a guard-manifest entry that says what it does not cover", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "guard-manifest.json"), "utf8"));
    const entry = manifest.scripts["check-attribution-names.js"];
    expect(entry).toBeTruthy();
    expect(entry.doesNotCover).toMatch(/the diff/i);
  });
});

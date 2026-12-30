// Row 4276. The rule that a cut is checked by re-running the step's own command assumes the re-run is
// a read, and that is a property of the workflows rather than of the rule. This pins the check that
// keeps the property.
//
// The block-scalar cases are the ones that matter: `>` folds and `|` does not, a trailing comment on
// the indicator changes nothing, and a paragraph break or a more-indented line is not folded. The
// check asks `js-yaml` rather than re-deriving those rules, so each case is YAML's own reading of the
// shape, and the two that must stay green are the two a hand-written fold got wrong.
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const SCRIPT = path.join(__dirname, "../../scripts/check-workflow-script-lines-read-only.mjs");

const run = (dir: string) => {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, "--dir", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, stdout, stderr: "" };
  } catch (error: any) {
    return { status: Number(error.status ?? -1), stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
};

const tree = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-lines-"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
};

const steps = (run: string) => ["jobs:", "  main:", "    steps:", ...run.split("\n").map((line) => `      ${line}`), ""].join("\n");

it("passes a workflow whose script lines carry no writing flag", () => {
  const dir = tree({ "ci.yml": steps("      - run: node scripts/check-a.mjs") });
  try {
    const { status, stdout } = run(dir);
    expect(status).toBe(0);
    expect(stdout).toContain("1 line(s) across 1 workflow(s)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reds a script line that carries --write, and names the line", () => {
  const dir = tree({ "ci.yml": steps("      - run: node scripts/check-a.mjs --write") });
  try {
    const { status, stderr } = run(dir);
    expect(status).toBe(1);
    expect(stderr).toContain("ci.yml:4");
    expect(stderr).toContain("--write");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reds a flag on a continuation line, which is the same command to the shell", () => {
  const dir = tree({ "ci.yml": steps("      - run: |\n          node scripts/check-a.mjs \\\n            --fix") });
  try {
    const { status, stderr } = run(dir);
    expect(status).toBe(1);
    expect(stderr).toContain("ci.yml:5");
    expect(stderr).toContain("--fix");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reds a flag on the second line of a folded block, which YAML runs as one command", () => {
  const dir = tree({ "ci.yml": steps("      - run: >\n          node scripts/check-a.mjs\n          --write") });
  try {
    const { status, stderr } = run(dir);
    expect(status).toBe(1);
    expect(stderr).toContain("ci.yml:5");
    expect(stderr).toContain("--write");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reds a folded block whose indicator carries a trailing comment", () => {
  // `run: > # a note` is a legal indicator, and YAML folds it exactly like a bare `>`.
  const dir = tree({ "ci.yml": steps("      - run: > # a note\n          node scripts/check-a.mjs\n          --write") });
  try {
    const { status, stderr } = run(dir);
    expect(status).toBe(1);
    expect(stderr).toContain("ci.yml:5");
    expect(stderr).toContain("--write");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not join a flag across a paragraph break, which YAML does not fold", () => {
  const dir = tree({ "ci.yml": steps("      - run: >\n          node scripts/check-a.mjs\n\n          --write") });
  try {
    const { status } = run(dir);
    expect(status).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not join a more-indented line, which YAML does not fold", () => {
  const dir = tree({ "ci.yml": steps("      - run: >\n          node scripts/check-a.mjs\n            --write") });
  try {
    const { status } = run(dir);
    expect(status).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not red a flag that only starts with the same letters", () => {
  const dir = tree({ "ci.yml": steps("      - run: node scripts/check-a.mjs --writeable") });
  try {
    const { status } = run(dir);
    expect(status).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses a tree with no script line instead of passing over nothing", () => {
  const dir = tree({ "ci.yml": steps("      - run: echo hello") });
  try {
    const { status, stderr } = run(dir);
    expect(status).toBe(2);
    expect(stderr).toContain("CANNOT RUN");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses a workflow it cannot parse instead of reading nothing from it", () => {
  // A second, valid workflow keeps `lines` above zero, so the only thing that can produce exit 2 here
  // is the parse failure rather than the empty-tree refusal.
  const dir = tree({ "ci.yml": "jobs: [unclosed\n", "other.yml": steps("      - run: node scripts/check-a.mjs") });
  try {
    const { status, stderr } = run(dir);
    expect(status).toBe(2);
    expect(stderr).toContain("CANNOT RUN");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

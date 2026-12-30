// A cut prepared against an older master can carry a block that landed in between, and git drops it
// only when the block is byte-identical. #2837's census step arrived a second time that way and a
// person reading the diff against the new parent was the only thing that caught it.
//
// The case builds real repositories rather than faking the diff: the question is what the script
// reads from git, so a fake of git would answer the question instead of asking it.
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const SCRIPT = path.join(__dirname, "../../scripts/check-prepared-cut-duplicates.mjs");

const run = (args: string[], cwd: string) =>
  execFileSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const git = (args: string[], cwd: string) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const repo = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepared-cut-"));
  git(["init", "-q", "-b", "master"], dir);
  git(["config", "user.email", "case@test.invalid"], dir);
  git(["config", "user.name", "case"], dir);
  return dir;
};

const write = (dir: string, file: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), body);
};

const commit = (dir: string, message: string) => {
  git(["add", "-A"], dir);
  git(["commit", "-q", "-m", message], dir);
  return git(["rev-parse", "HEAD"], dir).trim();
};

const BASE_CI = ["name: ci", "jobs:", "  main:", "    steps:", "      - name: Existing step", "        run: node scripts/existing.js", ""].join("\n");

const BLOCK = [
  "      - name: Refunded-minor census",
  "        run: node scripts/check-refunded-minor-writes.js --strict",
  "        if: always()",
  "",
].join("\n");

it("reports a hunk the cut adds that already landed at master between its base and now", () => {
  const dir = repo();
  try {
    write(dir, "ci.yml", BASE_CI);
    const base = commit(dir, "base");

    // The cut, prepared against `base`: it carries the block plus its own step.
    git(["checkout", "-q", "-b", "cut"], dir);
    write(dir, "ci.yml", `${BASE_CI}${BLOCK}      - name: The cut's own step\n        run: node scripts/its-own.js\n`);
    commit(dir, "the cut");

    // Meanwhile the same block landed on master, as a separate commit.
    git(["checkout", "-q", "master"], dir);
    write(dir, "ci.yml", `${BASE_CI}${BLOCK}`);
    commit(dir, "the block lands separately");
    git(["checkout", "-q", "cut"], dir);

    expect(() => run(["--base", base, "--master", "master"], dir)).toThrow();
    const report = (() => {
      try {
        run(["--base", base, "--master", "master"], dir);
        return "";
      } catch (error: any) {
        return String(error.stderr ?? "");
      }
    })();
    expect(report).toContain("already appear at master");
    expect(report).toContain("ci.yml");
    expect(report).toContain("Refunded-minor census");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not report a run whose lines are at master in another order", () => {
  // Found on this cut's own ci.yml: added lines that each exist at master, in a different order and
  // different steps, were reported as a duplicate by a set match. A check that flags boilerplate is a
  // check somebody turns off. The two lines below land at master consecutively, and the cut adds them
  // reversed - present as a set, never as a block.
  //
  // They land at master AFTER the base on purpose. A pair that also sat in the base would be left
  // alone by the base comparison, so the case would pass whatever the adjacency check did - which is
  // the shape of a case that cannot fail, and this one held exactly that shape before it was rebuilt.
  const dir = repo();
  try {
    const head = ["name: ci", "jobs:", "  main:", "    steps:", "      - name: One", ""].join("\n");
    write(dir, "ci.yml", head);
    const base = commit(dir, "base");
    git(["checkout", "-q", "-b", "cut"], dir);
    write(dir, "ci.yml", `${head}      - name: The cut's own step\n        run: |\n        if: github.event_name == 'pull_request'\n          echo three\n`);
    commit(dir, "the cut");
    git(["checkout", "-q", "master"], dir);
    write(dir, "ci.yml", `${head}        if: github.event_name == 'pull_request'\n        run: |\n`);
    commit(dir, "the two lines land separately");
    git(["checkout", "-q", "cut"], dir);

    const out = run(["--base", base, "--master", "master"], dir);
    expect(out).toContain("no hunk this branch adds already appears at master");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not compare a data file, where a repeated two-line run is structure rather than a duplicate", () => {
  // The false positive this cut hit on its own pull: a manifest's `"kind"` / `"job"` pair repeats once
  // per entry by design, so a consecutive two-line match there says nothing. Removing the skip makes
  // this case red, which is what keeps the boundary a rule rather than a convenient number.
  const dir = repo();
  try {
    const manifest = [
      "{",
      '  "scripts": {',
      '    "check-one.js": {',
      '      "kind": "guard",',
      '      "job": "identity",',
      '      "covers": "one"',
      "    },",
      '    "check-two.js": {',
      '      "kind": "guard",',
      '      "job": "identity",',
      '      "covers": "two"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    write(dir, "scripts/guard-manifest.json", manifest);
    const base = commit(dir, "base");
    git(["checkout", "-q", "-b", "cut"], dir);
    // The cut appends an entry whose first two lines are the pair already in the file.
    write(dir, "scripts/guard-manifest.json", manifest.replace('      "covers": "two"\n    }', '      "covers": "two"\n    },\n    "check-three.js": {\n      "kind": "guard",\n      "job": "identity",\n      "covers": "three"\n    }'));
    commit(dir, "the cut");
    git(["checkout", "-q", "master"], dir);
    write(dir, "other.json", "{}\n");
    commit(dir, "an unrelated commit");
    git(["checkout", "-q", "cut"], dir);

    const out = run(["--base", base, "--master", "master"], dir);
    expect(out).toContain("no hunk this branch adds already appears at master");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses an empty base instead of reporting a pass about a range it never resolved", () => {
  // A shallow clone makes `git merge-base` exit 1 with nothing on stdout, and a failing command
  // substitution inside an argument does not stop the script: it was handed an empty base and printed
  // a pass. A check that compared nothing must not read as a pass.
  const dir = repo();
  try {
    write(dir, "ci.yml", "name: ci\n");
    commit(dir, "base");

    let stderr = "";
    let status = 0;
    try {
      run(["--base", "", "--master", "master"], dir);
    } catch (error: any) {
      stderr = String(error.stderr ?? "");
      status = Number(error.status ?? 0);
    }
    expect(stderr).toContain("CANNOT RUN: no base to compare against");
    expect(status).toBe(2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not report a run that already sat in the base, because that is not a block that landed between", () => {
  // Row 4265. The census cut hit it: three of its own closers - `);`, `broke = true;`, `continue;`,
  // `}` - are at master consecutively and at the base consecutively, because every other function in
  // that file closes the same way. The check exists for a block that landed BETWEEN the base and the
  // master, so a run the base already carried is the cut repeating what was already there, which is a
  // different complaint. Putting the base comparison back reds this case and only this one.
  const dir = repo();
  try {
    const baseBody = [
      "const one = () => {",
      "  try {",
      "    work();",
      "  } catch {",
      "    broke = true;",
      "    continue;",
      "  }",
      "};",
      "",
    ].join("\n");
    write(dir, "a.js", baseBody);
    const base = commit(dir, "base");
    git(["checkout", "-q", "-b", "cut"], dir);
    write(dir, "a.js", `${baseBody}const two = () => {\n  try {\n    other();\n  } catch {\n    broke = true;\n    continue;\n  }\n};\n`);
    commit(dir, "the cut");
    git(["checkout", "-q", "master"], dir);
    write(dir, "b.js", "export const unrelated = 1;\n");
    commit(dir, "an unrelated commit");
    git(["checkout", "-q", "cut"], dir);

    const out = run(["--base", base, "--master", "master"], dir);
    expect(out).toContain("no hunk this branch adds already appears at master");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("reports a landed block that carries a blank line between its own lines", () => {
  // Row 4264. The blank used to close the run, so a block whose lines are separated by one became two
  // single-line runs and the floor of two made it invisible: master carried the block, the cut added it
  // again, and the script printed the clean sentence. Dropping the blank on both sides is what makes
  // the block one block again, and putting the break back reds this case and only this case.
  //
  // The block lands at master AFTER the cut's base, which is the shape the check exists for: a block
  // that sat in the base as well is not reported, because that is the cut repeating what was already
  // there rather than something landing under it.
  const dir = repo();
  try {
    const head = ["name: ci", "jobs:", "  main:", "    steps:", "      - name: Existing step", ""].join("\n");
    write(dir, "ci.yml", head);
    const base = commit(dir, "base");
    git(["checkout", "-q", "-b", "cut"], dir);
    // The cut's own step, then the block it carries with its blank line kept.
    write(dir, "ci.yml", `${head}      - name: The cut's own step\n        run: echo own\n      - name: Landed\n\n        run: echo landed\n`);
    commit(dir, "the cut");
    git(["checkout", "-q", "master"], dir);
    write(dir, "ci.yml", `${head}      - name: Landed\n\n        run: echo landed\n`);
    commit(dir, "the block lands separately");
    git(["checkout", "-q", "cut"], dir);

    let report = "";
    try {
      run(["--base", base, "--master", "master"], dir);
    } catch (error: any) {
      report = String(error.stderr ?? "");
    }
    expect(report).toContain("already appear at master");
    expect(report).toContain("ci.yml");
    expect(report).toContain("Landed");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not report a run whose lines are at master in different places rather than adjacently", () => {
  // Row 4262. The other half of the adjacency rule: master carries the two lines, but in two different
  // steps, so the cut that adds them together is not repeating a block - it is a set match that says
  // otherwise. The spec pinned the out-of-order shape and not this one, which is the gap the row names.
  //
  // Neither line is in the base: they land at master afterwards, in two separate commits, the `if:`
  // line under One and the `run: |` block under Two. A pair the base already carried would be left
  // alone by the base comparison, and this case would then pass whatever the adjacency check did.
  const dir = repo();
  try {
    const head = ["name: ci", "jobs:", "  main:", "    steps:", "      - name: One", ""].join("\n");
    write(dir, "ci.yml", head);
    const base = commit(dir, "base");
    git(["checkout", "-q", "-b", "cut"], dir);
    // The two lines together, which is how master never holds them.
    write(dir, "ci.yml", `${head}        if: github.event_name == 'pull_request'\n        run: |\n`);
    commit(dir, "the cut");
    git(["checkout", "-q", "master"], dir);
    // The `if:` line lands under One, in a commit of its own.
    write(dir, "ci.yml", `${head}        if: github.event_name == 'pull_request'\n`);
    commit(dir, "the if line lands under One");
    // The `run: |` block lands under a second step, in another commit: both lines at master, never
    // adjacent there.
    write(dir, "ci.yml", `${head}        if: github.event_name == 'pull_request'\n      - name: Two\n        run: |\n          echo two\n`);
    commit(dir, "the run block lands under Two");
    git(["checkout", "-q", "cut"], dir);

    const out = run(["--base", base, "--master", "master"], dir);
    expect(out).toContain("no hunk this branch adds already appears at master");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

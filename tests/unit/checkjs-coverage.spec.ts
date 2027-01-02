// Every .mjs file under scripts/ is either covered by checkJs or deferred with a reason.
//
// scripts/tsconfig.json is `allowJs: false`, so no .mjs in that folder was reached by the scripts
// typecheck lane. `tsconfig.checkjs.json` now covers the folder with one glob and names the files it
// cannot cover yet in `exclude`; this is the check that keeps those two lists equal, keeps the
// include a glob, and keeps the population the tree rather than the working copy. The case that
// matters is the one where the two registers disagree, because either disagreement is silent in tsc.
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

const ROOT = path.resolve(__dirname, "../..");

// Driven through the CLI rather than required: the check is an ES module and this suite is
// CommonJS, and the defect this file is about is a register that agrees with itself - so the cases
// read the same output a lane reads.
const run = (args: string[], cwd = ROOT) =>
  spawnSync("node", [path.join(ROOT, "scripts/checkjs-coverage.mjs"), ...args], { cwd, encoding: "utf8" });

const fixture = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkjs-coverage-"));
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
};

const config = (exclude: string[]) =>
  JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true }, include: ["scripts/**/*.mjs"], exclude }, null, 2);

describe("what checkJs covers under scripts/", () => {
  it("accounts for every .mjs in the tree at HEAD, and says which population answered", () => {
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("0 unaccounted");
    expect(result.stdout).toContain("(git)");
    expect(result.stdout).toMatch(/(\d+) \.mjs file\(s\) under scripts\/ in the tree at HEAD/);
  });

  it("names a file excluded from checkJs with no reason, instead of dropping it quietly", () => {
    // The direction the inversion made possible: an exclude is a file taken out of the lane, and
    // without an entry beside it nothing says why it is out.
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "scripts/deferred.mjs": "export const b = 2;\n",
      "scripts/nobody-explained-me.mjs": "export const c = 3;\n",
      "tsconfig.checkjs.json": config(["scripts/deferred.mjs", "scripts/nobody-explained-me.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/deferred.mjs": "not yet" }, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/nobody-explained-me.mjs");
      expect(result.stderr).toContain("outside checkJs with no reason recorded");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names a deferred entry that is still compiled, because the reason then describes nothing", () => {
    const dir = fixture({
      "scripts/compiled-anyway.mjs": "export const a = 1;\n",
      "tsconfig.checkjs.json": config([]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/compiled-anyway.mjs": "not yet" }, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/compiled-anyway.mjs");
      expect(result.stderr).toContain("the reason describes a file that is compiled");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an include that is a list, because a list is the gap reopening", () => {
    // The shape this project shipped first: an enumerated include means a new .mjs is outside every
    // lane until somebody remembers it, and nothing in the tree says so.
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "tsconfig.checkjs.json": JSON.stringify({ compilerOptions: { allowJs: true }, include: ["scripts/covered.mjs"] }, null, 2),
      "scripts/checkjs-deferred.json": JSON.stringify({}, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("a list here is the gap reopening");
      expect(result.stderr).toContain("scripts/covered.mjs");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names a register entry whose file left the tree, in both directions", () => {
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "tsconfig.checkjs.json": config(["scripts/gone.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/gone.mjs": "not yet", "scripts/also-gone.mjs": "not yet" }, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("tsconfig.checkjs.json excludes scripts/gone.mjs, which is not in the tree");
      expect(result.stderr).toContain("scripts/checkjs-deferred.json names scripts/also-gone.mjs, which is not in the tree");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails on a deferred entry with a blank reason, because an empty reason is how a register goes quiet", () => {
    const dir = fixture({
      "scripts/quiet.mjs": "export const b = 2;\n",
      "tsconfig.checkjs.json": config(["scripts/quiet.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/quiet.mjs": "   " }, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/quiet.mjs with no reason");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts the tree at HEAD rather than the working copy, so a scratch .mjs is not a file nobody decided about", () => {
    // A compiled spec or a scratch script in a working copy is not part of the register, and counting
    // it would make the check red for something that is not in the pull. Measured on a fixture repo
    // with one committed .mjs and one untracked: the untracked one is reported as not counted.
    const dir = fixture({
      "scripts/committed.mjs": "export const a = 1;\n",
      "tsconfig.checkjs.json": config([]),
      "scripts/checkjs-deferred.json": JSON.stringify({}, null, 2),
    });
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      spawnSync("git", ["add", "."], { cwd: dir });
      spawnSync("git", ["-c", "user.email=t@e.test", "-c", "user.name=t", "commit", "-qm", "fixture"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "scripts/scratch.spec.js.mjs"), "export const b = 2;\n");

      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("(git)");
      expect(result.stdout).toContain("1 .mjs file(s) under scripts/ in the tree at HEAD");
      expect(result.stdout).toContain("not in the tree and are not counted");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("type-checks exactly the files it says it covers, because a list nobody compiles is a list", () => {
    // The instrument's other half: the glob is a project, not a register. `--listFiles` is what tsc
    // actually reads, so it is held against the population minus the deferred list - the same
    // subtraction the check reports as covered. A glob that quietly stopped matching, or an exclude
    // that named a directory, would show up here and nowhere else.
    const listFiles = spawnSync("npx", ["tsc", "-p", path.join(ROOT, "tsconfig.checkjs.json"), "--pretty", "false", "--listFiles"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(listFiles.stdout + listFiles.stderr).not.toMatch(/error TS/);
    expect(listFiles.status).toBe(0);

    const compiled = listFiles.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.endsWith(".mjs") && line.includes("/scripts/"))
      .map((line) => line.slice(line.indexOf("/scripts/") + 1))
      .sort();

    const tree = spawnSync("git", ["ls-tree", "-r", "--name-only", "HEAD", "--", "scripts"], { cwd: ROOT, encoding: "utf8" })
      .stdout.split("\n")
      .filter((line) => line.endsWith(".mjs"))
      .sort();
    const deferred = Object.keys(
      JSON.parse(
        fs
          .readFileSync(path.join(ROOT, "scripts/checkjs-deferred.json"), "utf8")
          .replace(/^\s*\/\/.*$/gm, "")
          .replace(/^\s*\/\*[\s\S]*?\*\//gm, ""),
      ),
    ).sort();

    expect(compiled).toEqual(tree.filter((file) => !deferred.includes(file)));
  });
});

// Two holes the reviewers found on the first cut, both of them the register agreeing with itself.
describe("the include, and the register's growth", () => {
  it("refuses a config with no include, because tsc would compile nothing and this check would say covered", () => {
    // The widest form of the gap: with `include` deleted (or `[]`), `checked` is computed from the
    // tree, so every file reads as covered while the project compiles none of them, and the two
    // register directions stay equal because nothing moved.
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "tsconfig.checkjs.json": JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true } }, null, 2),
      "scripts/checkjs-deferred.json": JSON.stringify({}, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("has no include");
      expect(result.stderr).toContain("tsc compiles nothing");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an empty include the same way", () => {
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "tsconfig.checkjs.json": JSON.stringify({ compilerOptions: { allowJs: true }, include: [], exclude: [] }, null, 2),
      "scripts/checkjs-deferred.json": JSON.stringify({}, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("has no include");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a covered count below the floor, so a file can only be paid down", () => {
    // The register guards against silence and not against growth: a new script added to `exclude`
    // with a one-line reason keeps both lists equal and every other direction quiet, while the lane
    // covers one file fewer. The floor is what makes that cost a deliberate edit.
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "scripts/deferred.mjs": "export const b = 2;\n",
      "tsconfig.checkjs.json": config(["scripts/deferred.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/deferred.mjs": "not yet: checkJs reports errors here today" }, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "2"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("1 file(s) are covered by checkJs and this project's floor is 2");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a one-word reason, which is how a register goes quiet with a word instead of a blank", () => {
    const dir = fixture({
      "scripts/quiet.mjs": "export const b = 2;\n",
      "tsconfig.checkjs.json": config(["scripts/quiet.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/quiet.mjs": "not yet" }, null, 2),
    });
    try {
      const result = run(["--root", dir, "--floor", "0"]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("a reason has to say what would change it");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The floor's shape, not its number. A constant floor is the count the cut that wrote it achieved, so
// the first pay-down raises the covered count while the constant stays put, and a later regression
// that defers one file back lands on the old number and passes. The floor is therefore the base
// tree's covered count where that can be read, and the recorded constant only where it cannot - said
// out loud on the line it prints, because a floor that reads as self-maintaining and is not is worse
// than the constant.
describe("the floor follows the base", () => {
  const commit = (dir: string, message: string) => {
    spawnSync("git", ["add", "-A"], { cwd: dir });
    spawnSync("git", ["-c", "user.email=t@e.test", "-c", "user.name=t", "commit", "-qm", message], { cwd: dir });
    return spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  };

  it("raises the floor by itself when a file is paid down, so the gain cannot be lost in silence", () => {
    const dir = fixture({
      "scripts/a.mjs": "export const a = 1;\n",
      "scripts/b.mjs": "export const b = 2;\n",
      "tsconfig.checkjs.json": config(["scripts/b.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/b.mjs": "not yet: checkJs reports errors here today" }, null, 2),
    });
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      const base = commit(dir, "base: b deferred");
      // The pay-down: b leaves both lists, so the head covers two files where the base covered one.
      fs.writeFileSync(path.join(dir, "tsconfig.checkjs.json"), config([]));
      fs.writeFileSync(path.join(dir, "scripts/checkjs-deferred.json"), JSON.stringify({}, null, 2));
      commit(dir, "head: b paid down");

      const result = run(["--root", dir, "--base", base]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("2 covered");
      expect(result.stdout).toContain(`floor 1 from ${base.slice(0, 8)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reds a regression that lands on the constant the cut was written with", () => {
    // The case the constant could not see: base covers two, head covers one, and one is above a
    // constant written at one. Measured against the base, it is a regression.
    const dir = fixture({
      "scripts/a.mjs": "export const a = 1;\n",
      "scripts/b.mjs": "export const b = 2;\n",
      "tsconfig.checkjs.json": config([]),
      "scripts/checkjs-deferred.json": JSON.stringify({}, null, 2),
    });
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      const base = commit(dir, "base: both covered");
      fs.writeFileSync(path.join(dir, "tsconfig.checkjs.json"), config(["scripts/b.mjs"]));
      fs.writeFileSync(
        path.join(dir, "scripts/checkjs-deferred.json"),
        JSON.stringify({ "scripts/b.mjs": "not yet: checkJs reports errors here today" }, null, 2),
      );
      commit(dir, "head: b deferred");

      const result = run(["--root", dir, "--base", base]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("1 file(s) are covered by checkJs and this project's floor is 2");
      expect(result.stderr).toContain("a pay-down raises the floor by itself");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the recorded constant, and says so, when the base tree cannot be read", () => {
    // Eleven covered files, so the recorded constant is exactly met: the case is about the sentence
    // and not about the number, and a fixture smaller than the constant would red on the floor.
    const covered: Record<string, string> = {};
    for (let i = 1; i <= 11; i += 1) covered[`scripts/a${i}.mjs`] = `export const a${i} = ${i};\n`;
    const dir = fixture({
      ...covered,
      "tsconfig.checkjs.json": config([]),
      "scripts/checkjs-deferred.json": JSON.stringify({}, null, 2),
    });
    try {
      spawnSync("git", ["init", "-q"], { cwd: dir });
      commit(dir, "only");
      const result = run(["--root", dir, "--base", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("the base tree could not be read");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

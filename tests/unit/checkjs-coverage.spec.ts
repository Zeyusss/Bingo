// The .mjs files under scripts/ that checkJs covers, and the ones only deferred.
//
// scripts/tsconfig.json is `allowJs: false`, so no .mjs in that folder was reached by the scripts
// typecheck lane and a change to one was checked by nothing but running it. `tsconfig.checkjs.json`
// starts covering them a file at a time; this is the check that keeps its list honest against the
// folder, and the case that matters is the one where a file nobody listed is named rather than
// sitting silently outside every lane.
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";


const ROOT = path.resolve(__dirname, "../..");

// Driven through the CLI rather than required: the check is an ES module and this suite is
// CommonJS, and the defect this file is about is a register that agrees with itself - so the cases
// read the same output a lane reads.
const run = (args: string[]) =>
  spawnSync("node", [path.join(ROOT, "scripts/checkjs-coverage.mjs"), ...args], { cwd: ROOT, encoding: "utf8" });

const fixture = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "checkjs-coverage-"));
  for (const [name, body] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
};

const config = (include: string[]) =>
  JSON.stringify({ compilerOptions: { allowJs: true, checkJs: true }, include }, null, 2);

describe("what checkJs covers under scripts/", () => {
  it("accounts for every .mjs in the real tree", () => {
    // The population the instrument exists for. A new .mjs that nobody lists reds here until
    // someone decides which side of the line it is on.
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("0 unlisted");
    expect(result.stdout).toMatch(/(\d+) \.mjs file\(s\) under scripts/);
  });

  it("names a .mjs that is in neither list instead of letting it sit outside every lane", () => {
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "scripts/deferred.mjs": "export const b = 2;\n",
      "scripts/nobody-listed-me.mjs": "export const c = 3;\n",
      "tsconfig.checkjs.json": config(["scripts/covered.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/deferred.mjs": "not yet" }, null, 2),
    });
    try {
      const result = run(["--root", dir]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/nobody-listed-me.mjs");
      expect(result.stderr).toContain("nothing has decided whether checkJs covers it");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names a register entry whose file left the tree, in both directions", () => {
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "tsconfig.checkjs.json": config(["scripts/covered.mjs", "scripts/gone.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/also-gone.mjs": "not yet" }, null, 2),
    });
    try {
      const result = run(["--root", dir]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/gone.mjs, which is not in the tree");
      expect(result.stderr).toContain("scripts/also-gone.mjs, which is not in the tree");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails on a deferred entry with a blank reason, because an empty reason is how a register goes quiet", () => {
    // The reviewer's counterexample: `"scripts/zz-empty-reason.mjs": ""` passed, and the summary
    // still said "deferred with a reason". An empty string is the cheapest way to silence this
    // instrument, so it is a failure rather than a wording problem.
    const dir = fixture({
      "scripts/covered.mjs": "export const a = 1;\n",
      "scripts/quiet.mjs": "export const b = 2;\n",
      "tsconfig.checkjs.json": config(["scripts/covered.mjs"]),
      "scripts/checkjs-deferred.json": JSON.stringify({ "scripts/quiet.mjs": "   " }, null, 2),
    });
    try {
      const result = run(["--root", dir]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("scripts/quiet.mjs with no reason");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("type-checks the files it covers, because a list nobody compiles is a list", () => {
    // The instrument's other half: the include list is a project, not a register. Without this the
    // nine files would be named and still unchecked, which is the gap this row is about.
    const result = spawnSync("npx", ["tsc", "-p", path.join(ROOT, "tsconfig.checkjs.json"), "--pretty", "false"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(result.stdout + result.stderr).not.toMatch(/error TS/);
    expect(result.status).toBe(0);
  });
});

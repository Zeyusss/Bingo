// The `.mjs` coverage check, in the direction that matters: it reads the folder and subtracts the
// list, so a file nobody listed is an error. Row todo-01MAVDEX30F4963SPVPNM53102 - nothing typechecks
// a `.mjs` in this tree, so being run by a step, an npm script or a spec is all the coverage there is,
// and the instrument has to name the ones that have none.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(__dirname, "../..");
const CHECK = path.join(ROOT, "scripts/check-mjs-coverage.mjs");

// A fixture root with one `.mjs` under scripts/ and whatever covers it. `listed` writes the list,
// `mentioned` writes a spec that names the file, and `workflow` writes a ci.yml step that runs it.
const fixture = (options: { listed?: Record<string, string>; mentioned?: boolean; workflow?: boolean } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mjs-coverage-"));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "scripts", "zz-probe.mjs"), "export const x = 1;\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: {} }));
  // Always a list: a missing one is its own refusal (fail closed), and these cases are about the
  // entries rather than about the file being absent.
  fs.writeFileSync(
    path.join(dir, "scripts", "mjs-uncovered.json"),
    JSON.stringify({ files: options.listed ?? {} }, null, 2),
  );
  if (options.mentioned) {
    fs.mkdirSync(path.join(dir, "tests", "unit"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tests", "unit", "zz-probe.spec.ts"),
      'const run = spawnSync(process.execPath, ["scripts/zz-probe.mjs"]);\n',
    );
  }
  if (options.workflow) {
    fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "      - run: node scripts/zz-probe.mjs\n");
  }
  return dir;
};

const runOn = (dir: string) => {
  const result = spawnSync(process.execPath, [CHECK, "--root", dir], { encoding: "utf8" });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: result.status, said: `${result.stdout}${result.stderr}` };
};

describe("the .mjs coverage check", () => {
  it("names a file that no step, no npm script and no spec covers, and says both ways to fix it", () => {
    const { status, said } = runOn(fixture());
    expect(status).toBe(1);
    expect(said).toContain("scripts/zz-probe.mjs");
    expect(said).toContain("add `scripts/zz-probe.mjs` to scripts/mjs-uncovered.json");
    expect(said).toContain("a ci.yml step, an npm script, or a spec that spawns it");
  });

  it("leaves a file that is on the list alone, and counts it", () => {
    const { status, said } = runOn(fixture({ listed: { "scripts/zz-probe.mjs": "A one-off repair, run by hand." } }));
    expect(status).toBe(0);
    expect(said).not.toContain("is covered by no ci.yml step");
    expect(said).toContain("1 listed with a reason");
  });

  it("leaves a file a spec spawns alone, whichever suite the spec is in", () => {
    const { status, said } = runOn(fixture({ mentioned: true }));
    expect(status).toBe(0);
    expect(said).toContain("1 by a spec");
  });

  it("does not count an npm script as coverage, and says when a listed file is only run that way", () => {
    // An npm script is a place a lane runs a script, not a place its behaviour is checked. The row's own
    // census read only workflows and specs, so the four files named by the unit chain looked uncovered;
    // this check reads all three and still puts them on the list, with the npm run named in the reason.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mjs-coverage-npm-"));
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts", "zz-probe.mjs"), "export const x = 1;\n");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { unit: "node scripts/zz-probe.mjs" } }));
    fs.writeFileSync(path.join(dir, "scripts", "mjs-uncovered.json"), JSON.stringify({ files: {} }));
    const bare = spawnSync(process.execPath, [CHECK, "--root", dir], { encoding: "utf8" });
    expect(bare.status).toBe(1);
    expect(`${bare.stdout}${bare.stderr}`).toContain("scripts/zz-probe.mjs");

    fs.writeFileSync(
      path.join(dir, "scripts", "mjs-uncovered.json"),
      JSON.stringify({ files: { "scripts/zz-probe.mjs": "Run by an npm script, which is a run and not a case." } }),
    );
    const listed = spawnSync(process.execPath, [CHECK, "--root", dir], { encoding: "utf8" });
    fs.rmSync(dir, { recursive: true, force: true });
    const said = `${listed.stdout}${listed.stderr}`;
    expect(listed.status).toBe(0);
    expect(said).toContain("1 listed with a reason (1 of them run only by an npm script)");
  });

  it("reports a list entry that has since been covered, so the list cannot rot into a licence", () => {
    const { status, said } = runOn(
      fixture({ listed: { "scripts/zz-probe.mjs": "A one-off repair, run by hand." }, workflow: true }),
    );
    expect(status).toBe(1);
    expect(said).toContain("is on the list and is covered, so the entry is stale");
  });
});

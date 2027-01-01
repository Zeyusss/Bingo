// The selector a lane runs before a push, pinned on the shape that missed on #1754.
//
// The failure was not a wrong set but an invisible one: two specs render the buyer's order
// page, which imports the changed module itself, so they sit one hop past the direct
// importers - structurally outside a set built from direct importers - and were caught only
// because a filename filter happened to match their names. So this file measures the
// property rather than the size: a spec one hop out is selected and says `closure(2)`, the
// filename area is still selected when the graph reaches nothing, and a hop limit that binds
// says so instead of quietly returning a smaller set.
//
// The fixture tree is materialised from .txt copies for the same reason the route-guard
// fixtures are: a .spec.ts under tests/unit is collected by jest and would run here with no
// tests in it.
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
// The script is plain JavaScript and tests/tsconfig.specs.json keeps allowJs off on purpose - its
// header records that turning it on makes imported .js helpers `any` and hides 44 real implicit-any
// errors. So the module is required and given the shape this spec uses, rather than imported as an
// untyped module and recorded in the baseline as ten other specs' script imports are: a baseline
// entry is a permanent allowance, and an annotation here is the answer #1756 set for this class.
type Selected = { file: string; reasons: string[]; hops: number | null };
type Selection = {
  specs: Selected[];
  closure: Map<string, number>;
  fanIn: { file: string; specs: number }[];
  truncated: { limit: number; waiting: number } | null;
  specCount: number;
  specFiles: string[];
  sources: string[];
  readerSources: string[];
};
const { selectAffectedSpecs, report, IS_SPEC } = require("../../scripts/select-affected-specs") as {
  selectAffectedSpecs: (options: { root?: string; changed: string[]; maxHops?: number }) => Selection;
  report: (selection: Selection, options: { filesOnly: boolean; json: boolean }) => void;
  IS_SPEC: (file: string) => boolean;
};

const FIXTURES = path.join(__dirname, "fixtures/affected-specs");
const DEEP = "apps/order-service/src/utils/deep.ts";
const ORPHAN = "apps/order-service/src/utils/orphan.ts";

const materialise = () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "affected-specs-"));
  const walk = (from: string, to: string) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(path.join(to, entry.name), { recursive: true });
        walk(source, path.join(to, entry.name));
      } else {
        fs.copyFileSync(source, path.join(to, entry.name.replace(/\.ts\.txt$/, ".ts")));
      }
    }
  };
  walk(FIXTURES, target);
  return target;
};

const ROOT = materialise();
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const files = (changed: string[], maxHops?: number) =>
  selectAffectedSpecs({ root: ROOT, changed, maxHops }).specs.map((spec) => spec.file);
const reasonsFor = (changed: string[], file: string, maxHops?: number) =>
  selectAffectedSpecs({ root: ROOT, changed, maxHops }).specs.find((spec) => spec.file === file)?.reasons ?? null;

// The unit rule is written to match jest's default, and the shape it used to miss is the dotfile:
// `[^/]+\.` needs a character before the dot, so `tests/unit/.spec.ts` was collected by jest and not
// by the selector. A repeated-segment name was never the gap - `[^/]+` matches dots - so this pins
// both, and pins a name that is neither, so a rule that accepted everything would fail here too.
it("accepts the spec names jest collects, including the ones with no ordinary prefix", () => {
  expect(IS_SPEC("tests/unit/.spec.ts")).toBe(true);
  expect(IS_SPEC("tests/unit/x.spec.test.ts")).toBe(true);
  expect(IS_SPEC("tests/unit/order-notifications.job.spec.ts")).toBe(true);
  expect(IS_SPEC("tests/unit/e2e-wait-until.spec.js")).toBe(true);
  expect(IS_SPEC("tests/unit/myspec.ts")).toBe(false);
  expect(IS_SPEC("tests/unit/helpers.ts")).toBe(false);
});

describe("the affected-spec selector", () => {
  it("selects a spec one hop past a direct importer, and says how far out it is", () => {
    // deep <- middle <- top <- the spec. A set built from the direct importers of deep
    // contains middle and not the spec, which is the miss this walks past.
    expect(reasonsFor([DEEP], "tests/unit/closure-one-hop-past.spec.ts")).toEqual(["closure(3)"]);
  });

  it("keeps the filename area in the union when the graph reaches nothing", () => {
    // Nothing imports orphan.ts, so the closure is one file and selects no spec. The
    // filename selector is a union, not a replacement: it still answers.
    expect(files([ORPHAN])).toEqual(["tests/unit/refund-name-only.spec.ts"]);
    expect(reasonsFor([ORPHAN], "tests/unit/refund-name-only.spec.ts")).toEqual(["filename(refund)"]);
  });

  it("selects nothing rather than something when neither selector matches", () => {
    const selection = selectAffectedSpecs({ root: ROOT, changed: [ORPHAN] });
    expect(selection.specs.map((spec) => spec.file)).not.toContain("tests/unit/unrelated.spec.ts");
  });

  it("names the selector that chose each file in the output a lane reads", () => {
    const lines: string[] = [];
    const write = console.log;
    console.log = (line: string) => lines.push(String(line));
    try {
      report(selectAffectedSpecs({ root: ROOT, changed: [DEEP] }), { filesOnly: false, json: false });
    } finally {
      console.log = write;
    }
    // The #1754 failure was that nobody could see which set a spec was in, so the reason
    // is part of the output and not only of the data.
    expect(lines.join("\n")).toContain("tests/unit/closure-one-hop-past.spec.ts  closure(3)");
    expect(lines.join("\n")).toContain("tests/unit/refund-name-only.spec.ts  filename(refund)");
  });

  it("says the set was cut when a hop limit binds", () => {
    // The closure reaches middle at one hop and top at two; the spec imports top, so a
    // one-hop limit is what leaves it out - and the run has to say the limit bound rather
    // than return the smaller set as though it were the whole one.
    const cut = selectAffectedSpecs({ root: ROOT, changed: [DEEP], maxHops: 1 });
    expect(cut.specs.map((spec) => spec.file)).not.toContain("tests/unit/closure-one-hop-past.spec.ts");
    expect(cut.truncated).toEqual({ limit: 1, waiting: 1 });

    const lines: string[] = [];
    const write = console.log;
    console.log = (line: string) => lines.push(String(line));
    try {
      report(cut, { filesOnly: false, json: false });
    } finally {
      console.log = write;
    }
    expect(lines.join("\n")).toContain("hop limit 1 reached");
  });

  // The printed counts are what a lane quotes into a PR body, and the by-name arm does not
  // move with the diff: FILENAME_AREA is matched against each spec's own filename, so a
  // one-file YAML change reports the same by-name count as a change to the refund module - a
  // number that reads as coverage of a diff it never looked at. So the report names the two
  // populations apart, and this pins both halves: the baseline is identical across three
  // different changes, the responsive count is not, and the set the report describes is exactly
  // the set the selection holds.
  const capture = (changed: string[], options: { filesOnly: boolean; json: boolean } = { filesOnly: false, json: false }) => {
    const selection = selectAffectedSpecs({ root: ROOT, changed });
    const lines: string[] = [];
    const write = console.log;
    console.log = (line: string) => lines.push(String(line));
    try {
      report(selection, options);
    } finally {
      console.log = write;
    }
    return { selection, lines, text: lines.join("\n") };
  };

  it("separates the diff-responsive part of the set from the by-name baseline", () => {
    const yaml = capture([".github/workflows/ci.yml"]);
    const source = capture([DEEP]);
    const spec = capture(["tests/unit/unrelated.spec.ts"]);

    for (const run of [yaml, source, spec]) {
      // The headline is the unique set, not a sum of arms, and it is the set that was selected.
      expect(run.text).toContain(`selected ${run.selection.specs.length} of ${run.selection.specCount} specs`);
      expect(run.text).toContain("do not add up");
      // The by-name baseline is the same for every change: one fixture spec is named for the area.
      expect(run.text).toContain("fixed baseline by name: 1");
      // Nothing the report prints may add or drop a spec from the selection.
      for (const selected of run.selection.specs) {
        expect(run.lines).toContain(`  ${selected.file}  ${selected.reasons.join(" ")}`);
      }
    }

    // A diff with no source and no spec in it responds through no arm at all; the other two do.
    expect(yaml.text).toContain("responds to this diff: 0");
    expect(source.text).not.toContain("responds to this diff: 0");
    expect(spec.text).not.toContain("responds to this diff: 0");
  });

  it("keeps the machine-readable and files-only output exactly as it was", () => {
    const json = capture([DEEP], { filesOnly: false, json: true });
    const parsed = JSON.parse(json.text) as { specs: Selected[]; specCount: number; sourceCount: number };
    expect(parsed.specs.map((selected) => selected.file)).toEqual(json.selection.specs.map((selected) => selected.file));
    expect(Object.keys(parsed).sort()).toEqual(["closure", "fanIn", "sourceCount", "specCount", "specs", "truncated"]);

    const filesOnly = capture([DEEP], { filesOnly: true, json: false });
    expect(filesOnly.lines).toEqual(filesOnly.selection.specs.map((selected) => selected.file));
  });

  it("refuses a --files path that is not on disk instead of selecting around it", () => {
    // Exit 2 is "the selection did not happen", which must never read as an empty set.
    const result = spawnSync(
      process.execPath,
      [path.join(__dirname, "../../scripts/select-affected-specs.js"), "--files", "apps/order-service/src/utils/not-a-file.ts"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("not on disk");
  });
});

// The two edges that are not the import graph, on the real tree rather than the fixture: the
// property is about the tree a lane runs the selector on, so a fixture that models it would be a
// second thing to keep true. Both cases were red before the edges existed - #2601 broke five
// pr-verdict specs and #2607 broke two typecheck-gate specs, and a helpers change left 73
// importing specs to a hand-grep, each found by CI's full run after a lane had gone green.
describe("the edges the import graph cannot carry", () => {
  it("selects the spec that names a changed script", () => {
    const selection = selectAffectedSpecs({ changed: ["scripts/typecheck-changed-apps.js"] });
    const named = selection.specs.find((spec) => spec.file === "tests/unit/typecheck-gate.spec.ts");
    // A spec that spawns a script imports nothing from it, so there is no importer edge to have:
    // the text edge is the only rule that can select this file, and it says so.
    expect(named?.reasons).toEqual(["text(scripts/typecheck-changed-apps.js)"]);

    // A second script, one another spec describes, so the case cannot be proving its own fixture:
    // the same edge selects that spec, and only that rule can.
    const identity = selectAffectedSpecs({ changed: ["scripts/check-commit-identity.js"] });
    const gate = identity.specs.find((spec) => spec.file === "tests/unit/commit-identity-gate.spec.ts");
    expect(gate?.reasons).toEqual(["text(scripts/check-commit-identity.js)"]);

    // The printed count a lane quotes has to include the arm that selected the file, or a run
    // prints a responsive spec under a headline that says none responded. The number is read as
    // a pattern rather than pinned: this spec names the first script itself, so it is one of the
    // specs the edge selects.
    const lines: string[] = [];
    const write = console.log;
    console.log = (line: string) => lines.push(String(line));
    try {
      report(selection, { filesOnly: false, json: false });
    } finally {
      console.log = write;
    }
    expect(lines.join("\n")).toMatch(/responds to this diff: [1-9]\d* \(changed \d+, dependency \d+, text [1-9]\d*;/);
  });

  it("selects the specs that import a helper which reads the changed file", () => {
    // The hop the graph did not have. `tests/helpers/prisma-double.ts` reads `prisma/schema.prisma`,
    // and its importers see a schema change through it: they were selected when the helper itself
    // changed - the case above - and selected by nothing when the schema changed, which is a spec
    // that reads the schema at one remove and no edge that says so. Measured before the fix: eight
    // of the helper's twenty-six importers were missing from a schema change, this one among them.
    const selection = selectAffectedSpecs({ changed: ["prisma/schema.prisma"] });
    const throughHelper = selection.specs.find((spec) => spec.file === "tests/unit/guarded-write-counts.spec.ts");
    expect(throughHelper?.reasons).toEqual(["closure(1)"]);
    // The helper is walked as a changed file, and the tool names it, so a set that grew by eight
    // has a line saying why rather than a number nobody can account for.
    expect(selection.readerSources).toEqual(["tests/helpers/prisma-double.ts"]);
    // And the spec that names the schema itself is still reached the way it was, by the map.
    const direct = selection.specs.find((spec) => spec.file === "tests/unit/prisma-double-schema-fields.spec.ts");
    expect(direct?.reasons).toContain("text(prisma/schema.prisma)");
  });

  it("selects the specs that import a changed helper", () => {
    const selection = selectAffectedSpecs({ changed: ["tests/helpers/raw-command.ts"] });
    const importing = selection.specs.find((spec) => spec.file === "tests/unit/order-event-key-position.spec.ts");
    // `tests/helpers` is a source root, so this is the ordinary dependency edge at one hop - not
    // a text match, and not a filename guess.
    expect(importing?.reasons).toEqual(["closure(1)"]);
  });
});


// The population is what the two jest configs collect, not what a filename looks like. The rule this
// replaced was `.spec.tsx?` for both roots: right for integration, which declares
// `testMatch: ["**/*.spec.ts"]`, and wrong for unit, which declares no testMatch and so runs jest's
// default. `tests/unit/e2e-wait-until.spec.js` is collected and run there, and the selector could
// not see it at all - not unselected, uncounted - so a change to the job file it reads selected 347
// specs and not that one.
describe("the spec population is what the configs collect", () => {
  it("selects the .js spec the unit config runs", () => {
    const selection = selectAffectedSpecs({ changed: ["apps/order-service/src/jobs/order-notifications.job.ts"] });
    const js = selection.specs.find((spec) => spec.file === "tests/unit/e2e-wait-until.spec.js");
    expect(js).toBeTruthy();
    expect(js!.reasons).toContain("text(apps/order-service/src/jobs/order-notifications.job.ts)");
  });

  it("is exactly the set jest lists, in both directions", () => {
    const root = path.join(__dirname, "../..");
    // The two rules this population is derived from, read as text so the derivation is checked
    // against the config rather than remembered, and so a change to either config selects this spec
    // through the text map the way every other spec that pins a file does.
    const unitConfig = fs.readFileSync(path.join(root, "jest.unit.config.js"), "utf8");
    const integrationConfig = fs.readFileSync(path.join(root, "jest.integration.config.js"), "utf8");
    expect(unitConfig).toContain('roots: ["<rootDir>/tests/unit"]');
    expect(unitConfig).not.toMatch(/^\s*test(?:Match|Regex)/m);
    expect(integrationConfig).toContain('roots: ["<rootDir>/tests/integration"]');
    expect(integrationConfig).toContain('testMatch: ["**/*.spec.ts"]');
    const listed = (config: string) =>
      execFileSync(process.execPath, [path.join(root, "node_modules/jest/bin/jest.js"), "-c", config, "--listTests"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      })
        .split("\n")
        .filter(Boolean)
        .map((file) => path.relative(root, file).split(path.sep).join("/"));
    const running = [...listed("jest.unit.config.js"), ...listed("jest.integration.config.js")].sort();
    // A count alone would pass a swap of one file for another, which is the shape of the bug this
    // pins: the pattern named a different set from the one that runs and nothing compared them.
    const { specFiles } = selectAffectedSpecs({ changed: [] });
    expect([...specFiles].sort()).toEqual(running);
  }, 60000);
});

// The text edge for files that are not scripts. #2810 renamed a counter in
// `apps/order-service/src/jobs/order-lifecycle.job.ts` and `tests/unit/refund-sweep-guards.spec.ts`
// pins the old literal as source text; the selector's text edge only looked at `scripts/`, so the
// spec was invisible to the change and `main` went red at the first head where a run completed. The
// edge reads the map of files specs read as text now, for every changed file whatever directory it
// lives in, and this is the case for the landing it missed.
describe("the text edge reaches a file that is not a script", () => {
  it("selects the sweep guards when the job file they read as text changes", () => {
    const selection = selectAffectedSpecs({
      changed: ["apps/order-service/src/jobs/order-lifecycle.job.ts"],
    });
    const guards = selection.specs.find((spec) => spec.file === "tests/unit/refund-sweep-guards.spec.ts");
    expect(guards).toBeTruthy();
    expect(guards!.reasons).toContain("text(apps/order-service/src/jobs/order-lifecycle.job.ts)");
  });

  it("still selects the ObjectId acceptance spec when the script it reads changes", () => {
    const selection = selectAffectedSpecs({ changed: ["scripts/check-objectid-columns.mjs"] });
    const acceptance = selection.specs.find(
      (spec) => spec.file === "tests/unit/objectid-id-column-acceptance.spec.ts",
    );
    expect(acceptance).toBeTruthy();
    expect(acceptance!.reasons).toContain("text(scripts/check-objectid-columns.mjs)");
  });
});

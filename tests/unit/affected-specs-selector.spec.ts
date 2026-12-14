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
import { spawnSync } from "child_process";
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
  sources: string[];
};
const { selectAffectedSpecs, report } = require("../../scripts/select-affected-specs") as {
  selectAffectedSpecs: (options: { root?: string; changed: string[]; maxHops?: number }) => Selection;
  report: (selection: Selection, options: { filesOnly: boolean; json: boolean }) => void;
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

// The e2e step that runs the backfill spec twice in one database.
//
// It exists for one reason, and the reason is invisible in a diff: the spec's afterAll cleanup
// would not fail if it were removed, because in a single run every assertion passes either way -
// the count it protects is taken against the whole collection and those rows are the ones the run
// seeded. A second run in the same database is the only execution that tells a cleaned database
// from a dirty one. So the second run reads as redundancy to anyone who has not read why it is
// there, and a body paragraph does not survive the body.
//
// These cases hold the shape rather than the prose: the step exists, it runs that one spec, it
// runs it twice through a loop of two, and both runs share one test database. A step kept with the
// second run dropped reds here, which is the change a future reader is most likely to make.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "../..");
const workflow = readFileSync(join(root, ".github/workflows/e2e.yml"), "utf8");
const STEP = "The backfill spec twice in one database";
const SPEC = "tests/integration/chargeback-open-backfill-apply.spec.ts";
const TWICE = /for run in 1 2;?\s*do/;

/** The whole step - env and run - so a change to either is seen, ending where the next step starts. */
const stepBlock = (text: string, name: string): string => {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^\\s*- name: ${name}\\s*$`).test(line));
  if (start < 0) throw new Error(`no step named "${name}" in the workflow`);
  const indent = (lines[start].match(/^\s*/) || [""])[0].length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const lineIndent = (lines[i].match(/^\s*/) || [""])[0].length;
    if (lines[i].trim() !== "" && lineIndent <= indent && /^\s*- /.test(lines[i])) {
      return lines.slice(start, i).join("\n");
    }
  }
  return lines.slice(start).join("\n");
};

describe("the step that runs the backfill spec twice", () => {
  const block = stepBlock(workflow, STEP);

  it("is the step that runs that spec", () => {
    expect(block).toContain(SPEC);
  });

  it("runs it twice, through a loop of two rather than two copies of the line", () => {
    // A copy-pasted second run drifts the day one of the two is edited; a loop of two says the
    // number is the point.
    expect(block).toMatch(TWICE);
    expect(block.split(SPEC)).toHaveLength(2);
  });

  it("runs both against one database whose name says it is a test database", () => {
    // One database is what makes the second run a test of the cleanup rather than of a fresh
    // start, and the name is what the spec's own assertTestDatabase accepts.
    const url = /MONGO_TEST_URL:\s*(\S+)/.exec(block)?.[1] ?? "";
    expect(url).toContain("_test?");
    expect(block).toContain("set -euo pipefail");
  });

  it("does not use the database the rest of the suite shares", () => {
    // This spec counts rows in the whole collection, so the shared database's leftovers would
    // break the first run before the cleanup was ever exercised.
    expect(block).not.toContain("bingo_integration_test");
  });

  it("reds on the change a future reader is most likely to make, a single run", () => {
    const once = workflow.replace(TWICE, "for run in 1; do");
    expect(once).not.toBe(workflow);
    expect(() => {
      if (!TWICE.test(stepBlock(once, STEP))) throw new Error("the step runs the spec once");
    }).toThrow(/runs the spec once/);
  });
});

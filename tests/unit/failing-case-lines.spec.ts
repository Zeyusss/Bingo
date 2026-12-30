// The FAIL branch of tools/run-main-gates.mjs printed `CASE  undefined` on the first real run: the
// parser returns two kinds - a `case` it read and an `unnamed` spec it could not - and the runner
// printed `item.name` for both. `unnamed` carries a `file`, not a `name`, and that kind is the
// row's own state: "1 failed of 101, unnamed". So the cases here are the two kinds, the cap, and
// the step with no parser at all.
import { caseLines } from "../../scripts/lib/failing-case-lines";

const NAMED = [
  "FAIL tests/unit/source-pin-admin-sellers.spec.ts",
  "  ● source pins: the admin sellers controller reads the value it prints",
  "",
  "    expect(received).toContain(expected)",
  "",
  '    Expected substring: "sellers.verificationStatus"',
  '    Received string:    "sellers.status"',
  "",
  "      182 |   expect(source).toContain(\"sellers.verificationStatus\");",
  "",
  "Test Suites: 1 failed, 12 passed, 13 total",
  "Tests:       1 failed, 100 passed, 101 total",
].join("\n");

const UNNAMED = ["FAIL tests/unit/example.spec.ts", "Tests: 1 failed, 1 total"].join("\n");

describe("the failing-case lines the gate runner prints", () => {
  it("names a case the parser could read", () => {
    const { lines, named } = caseLines(NAMED, "jest");
    expect(named).toBe(true);
    expect(lines[0]).toBe("CASE  source pins: the admin sellers controller reads the value it prints");
  });

  // The defect this module exists for: an unnamed spec is a sentence naming the file, never a bare
  // `undefined` where a case name should be.
  it("says a spec could not be named instead of printing undefined", () => {
    const { lines, named } = caseLines(UNNAMED, "jest");
    expect(named).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("tests/unit/example.spec.ts");
    expect(lines[0]).toContain("named no failing case the parser can read");
    expect(lines.join("\n")).not.toContain("undefined");
  });

  it("prints the case name from a long summary, which the twelve-line tail could not", () => {
    const long = [
      "FAIL tests/unit/source-pin-admin-sellers.spec.ts",
      "  ● source pins: the admin sellers controller reads the value it prints",
      "",
      "    expect(received).toContain(expected)",
      "",
      "  console.log",
      ...Array.from({ length: 30 }, (_, index) => `    scanned root ${index}: ${index * 7} files`),
      "",
      "Tests: 1 failed, 100 passed, 101 total",
    ].join("\n");
    const { lines } = caseLines(long, "jest");
    expect(lines[0]).toContain("source pins: the admin sellers controller reads the value it prints");
    // The same twelve lines the runner used to print carry no case name at all.
    expect(long.trim().split("\n").slice(-12).join("\n")).not.toContain("source pins");
  });

  it("caps the list and counts the rest rather than growing without bound", () => {
    const many = Array.from({ length: 30 }, (_, index) => `FAIL tests/unit/spec-${index}.spec.ts`).join("\n");
    const { lines, total } = caseLines(many, "jest");
    expect(total).toBe(30);
    expect(lines).toHaveLength(26);
    expect(lines.at(-1)).toBe("CASE  ... and 5 more");
  });

  it("prints nothing for a step that has no case parser", () => {
    const { lines, named } = caseLines(NAMED, null);
    expect(named).toBe(false);
    expect(lines).toEqual([]);
  });

  it("does not print the summary line as a case", () => {
    const { lines } = caseLines(NAMED, "jest");
    expect(lines.join("\n")).not.toContain("Test Suites:");
  });
});

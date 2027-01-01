// The unit suite's summary, which is a reporting change and therefore the kind that cannot fail.
//
// Row 4119. The step's whole job is to put jest's own counts on the run page, so the cases here are
// about the two ways a summary can lie while looking fine: a run that reached no summary must not
// read as a suite with nothing to report, and a count must be the one the run printed rather than
// one this code added up. The fixture text is jest's own closing block, including the shapes it
// prints for skipped and failed cases, because the parser reads text rather than a JSON report.
//
// Row 4494. The log is the suite's whole captured output, not only its report: a spec that prints a
// sample failure block prints it into the same text, and a reader that took any line shaped like one
// put `tests/unit/source-pin-admin-sellers.spec.ts` - a file that has never existed here - on the
// page over a run whose own counts said everything passed. The fixtures below name real specs for
// the run's own lines, and the `sample` fixture is the block the suite prints, naming a spec that is
// not in this tree.
import fs from "fs";
import os from "os";
import path from "path";

const { parseJestSummary, summaryLines, main } = require("../../scripts/unit-summary");

const green = [
  "PASS tests/unit/failing-case-lines.spec.ts",
  "",
  "Test Suites: 106 passed, 106 total",
  "Tests:       1400 passed, 1400 total",
  "Snapshots:   0 total",
  "Time:        412.531 s",
].join("\n");

const red = [
  "FAIL tests/unit/failing-case-lines.spec.ts",
  "  ● the cap is read before it is written",
  "",
  "    expect(received).toBe(expected)",
  "",
  "PASS tests/unit/unit-suite-summary.spec.ts",
  "",
  "Test Suites: 1 failed, 105 passed, 106 total",
  "Tests:       3 failed, 1397 passed, 1400 total",
  "Snapshots:   0 total",
  "Time:        418.004 s",
].join("\n");

/** The sample failure block the suite prints, verbatim: a spec that has never existed, with counts. */
const sample = [
  "FAIL tests/unit/source-pin-admin-sellers.spec.ts",
  "  ● source pins: the admin sellers controller reads the value it prints",
  "",
  "    expect(received).toContain(expected)",
  "",
  "Test Suites: 1 failed, 12 passed, 13 total",
  "Tests:       1 failed, 100 passed, 101 total",
].join("\n");

describe("the unit summary says what the run said", () => {
  it("puts a green run's counts on the page, in jest's own words", () => {
    const lines = summaryLines(green);
    expect(lines).toContain("**Tests:** 1400 passed, 1400 total");
    expect(lines).toContain("**Suites:** 106 passed, 106 total");
    expect(lines.join("\n")).not.toContain("Failing specs");
  });

  it("keeps a failing run's counts and names the spec that failed", () => {
    const lines = summaryLines(red);
    expect(lines).toContain("**Tests:** 3 failed, 1397 passed, 1400 total");
    expect(lines).toContain("**Suites:** 1 failed, 105 passed, 106 total");
    expect(lines).toContain("- `tests/unit/failing-case-lines.spec.ts`");
    // The passing spec in the same log is not a failing one.
    expect(lines).not.toContain("- `tests/unit/unit-suite-summary.spec.ts`");
  });

  it("does not put a sample line the suite printed on the page as a failing spec", () => {
    // The row's own shape: a green run, and a spec's printed sample riding along in the log. The page
    // reported the sample as a failure of a spec that has never existed in this repository.
    const text = summaryLines([sample, "", green].join("\n")).join("\n");
    expect(text).not.toContain("source-pin-admin-sellers");
    expect(text).not.toContain("Failing specs");
    expect(text).toContain("**Tests:** 1400 passed, 1400 total");
  });

  it("takes the counts from the run's closing block, not from a sample earlier in the log", () => {
    // The sample carries its own `Tests:` line. Reading the first match put its 1 failed over a run
    // of 1400 passing cases; jest prints its closing block once, at the end.
    const lines = summaryLines([sample, "", green].join("\n"));
    expect(lines).toContain("**Tests:** 1400 passed, 1400 total");
    expect(lines).toContain("**Suites:** 106 passed, 106 total");
    expect(lines.join("\n")).not.toContain("101 total");
  });

  it("keeps the spec that failed when a sample rides along in a red run, and says what it dropped", () => {
    const text = summaryLines([sample, "", red].join("\n")).join("\n");
    expect(text).toContain("- `tests/unit/failing-case-lines.spec.ts`");
    expect(text).not.toContain("source-pin-admin-sellers");
    // The counts say one suite failed and the log named two. The page says the extra name is not a
    // spec here rather than listing fewer specs than the count it printed a line above.
    expect(text).toContain("1 more failing suite in the counts above");
  });

  it("says nothing about dropped names when every name in the log is a spec here", () => {
    expect(summaryLines(red).join("\n")).not.toContain("more failing suite");
  });

  it("prints a category it does not interpret exactly as the run printed it", () => {
    // jest prints `skipped` and `todo` in the same line. A summary that recomputed the total from
    // the parts would drop them; this one carries the line through untouched.
    const lines = summaryLines("Tests:       5 skipped, 1395 passed, 1400 total\n");
    expect(lines).toContain("**Tests:** 5 skipped, 1395 passed, 1400 total");
  });

  it("says a run reached no summary rather than showing an empty page", () => {
    const lines = summaryLines("npm ERR! missing script: test:unit\n", { log: "/tmp/ci-logs/unit.log" });
    const text = lines.join("\n");
    expect(text).toContain("/tmp/ci-logs/unit.log");
    expect(text).toContain("did not reach its own summary");
    // The one thing it must not say about a run that never finished: a count.
    expect(text).not.toContain("passed");
  });

  it("writes that sentence and still exits 0 when the log was never captured", () => {
    // An earlier step failing means the unit log does not exist. The unit step already went red for
    // that reason, so this reader reports the absence and leaves the exit status alone.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-summary-"));
    const summary = path.join(dir, "summary.md");
    const write = jest.spyOn(process.stdout, "write").mockImplementation(() => true);
    let status: number;
    try {
      status = main(["--log", path.join(dir, "absent.log"), "--summary", summary]);
    } finally {
      write.mockRestore();
    }
    expect(status).toBe(0);
    const body = fs.readFileSync(summary, "utf8");
    expect(body).toContain("### Unit suite");
    expect(body).toContain("No unit log was captured");
    expect(body).not.toContain("passed");
  });

  it("does not fail the job when the log cannot be read", () => {
    // `existsSync` is a hint, not a lock: the file can be gone or unreadable between the two calls.
    // A directory at the path makes readFileSync throw the way an unreadable file would, and the
    // step's contract is that it exits 0 on every path it can reach - the suite's own status is the
    // gate, and a reporter that fails the job it describes is the one failure this step must not
    // have.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-summary-"));
    const log = path.join(dir, "unit.log");
    fs.mkdirSync(log);
    const summary = path.join(dir, "summary.md");
    const write = jest.spyOn(process.stdout, "write").mockImplementation(() => true);
    let status: number;
    try {
      status = main(["--log", log, "--summary", summary]);
    } finally {
      write.mockRestore();
    }
    expect(status).toBe(0);
    const body = fs.readFileSync(summary, "utf8");
    expect(body).toContain("could not be read");
    expect(body).not.toContain("passed");
  });

  it("does not fail the job when the summary itself cannot be written", () => {
    // There is nowhere to report a failed summary write to, because the summary is the report. The
    // exit status is what the job reads, so it stays 0 and the line is simply not there.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-summary-"));
    const summary = path.join(dir, "not-a-directory", "summary.md");
    const write = jest.spyOn(process.stdout, "write").mockImplementation(() => true);
    let status: number;
    try {
      status = main(["--log", path.join(dir, "unit.log"), "--summary", summary]);
    } finally {
      write.mockRestore();
    }
    expect(status).toBe(0);
    expect(fs.existsSync(summary)).toBe(false);
  });

  it("reads a summary line that only a suite count carries", () => {
    // A run killed mid-suite can print the suites line and never reach the tests line. The page
    // still has to show what the run got to.
    const { suites, tests } = parseJestSummary("Test Suites: 4 failed, 102 passed, 106 total\n");
    expect(suites).toBe("4 failed, 102 passed, 106 total");
    expect(tests).toBeNull();
    expect(summaryLines("Test Suites: 4 failed, 102 passed, 106 total\n")).toContain(
      "**Suites:** 4 failed, 102 passed, 106 total",
    );
  });
});

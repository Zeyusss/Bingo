// A failed e2e step names its failing cases on the run page.
//
// The two fixtures are the shape each runner prints, not a paraphrase: `integration.log` is the
// output of the integration step in run 48925834644 (2026-12-12) cut down to its structure -
// jest's `FAIL <path>` line, a `● <case>` block per failing case with a stack, a `● Console`
// block that is not a case, the same failing file listed again in the closing summary, and the
// `Tests:` line. `flows.log` is the flows runner's `FAIL <name>: <why>` line, three times.
//
// What this spec cannot show is that GitHub renders an `::error::` line as an annotation; only a
// real run does that. What it does show is that the lines are produced, one per case, with the
// case named and the file attached, that a case is not printed twice because jest repeats its
// list, and that a step which failed before any case ran reads differently from a suite that ran
// and failed - which is the distinction the board was missing when it reported the teardown
// instead of the spec.
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Found = { kind: string; file?: string; name: string; why?: string };

const { annotationsFor, render, main } = require("../../scripts/name-failing-cases") as {

  annotationsFor: (text: string, flavour: string, options?: { root?: string; specExists?: (file: string) => boolean }) => Found[];
  render: (found: Found[]) => { lines: string[]; cases: number };
  main: (argv: string[]) => number;
};

const ROOT = join(__dirname, "../..");
// The parsing cases name specs that are not in this tree, on purpose: they are about shapes in the
// printed text, not about the tree. The tree rule has its own cases below, against the real root.
const PARSER_ONLY = { specExists: () => true };

const FIXTURES = join(__dirname, "fixtures/e2e-failing-cases");
const jestLog = () => readFileSync(join(FIXTURES, "integration.log"), "utf8");
const flowsLog = () => readFileSync(join(FIXTURES, "flows.log"), "utf8");

/** Everything `main` printed, so the CLI path is driven rather than only its parts. */
const capture = (argv: string[]): string[] => {
  const printed: string[] = [];
  const log = jest.spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(String(line));
  });
  try {
    expect(main(argv)).toBe(0);
  } finally {
    log.mockRestore();
  }
  return printed;
};

describe("the integration step's output", () => {
  it("names every failing case once, even though jest repeats its list", () => {
    const cases = annotationsFor(jestLog(), "jest", PARSER_ONLY).filter((item: Found) => item.kind === "case");
    expect(cases).toHaveLength(2);
    expect(cases[0].name).toBe(
      "a chargeback debit keyed per order › credits it once its order has one won dispute, and a second pass writes nothing",
    );
    expect(cases[1].name).toBe(
      "a chargeback debit keyed per order › writes nothing while its dispute is still open, and keeps the row counted",
    );
  });

  it("attaches the spec file to each case, and not a console block", () => {
    const cases = annotationsFor(jestLog(), "jest", PARSER_ONLY).filter((item: Found) => item.kind === "case");
    for (const item of cases) {
      expect(item.file).toBe("tests/integration/seller-ledger-legacy-chargeback-credit.spec.ts");
    }
    expect(cases.some((item: Found) => /console/i.test(item.name))).toBe(false);
  });

  it("carries jest's own count as one line", () => {
    const { lines } = render(annotationsFor(jestLog(), "jest", PARSER_ONLY));
    expect(lines).toContain("::error::Tests: 8 failed, 195 passed, 203 total");
    expect(lines.filter((line) => line.startsWith("::error file="))).toHaveLength(2);
  });
});

// A complaint printed inside a console block sits at the same two-space indent a failure header
// uses, so indentation alone cannot separate them. Naming one puts a case on the run page that
// nobody wrote, which is worse than naming nothing: the next reader goes looking for it. The
// shape below is the one that cost an afternoon - a React warning logged by the test, formatted
// with a leading bullet, above the failure that was the actual finding.
const complaintAboveFailure = [
  "FAIL tests/integration/seller-ledger-legacy-chargeback-credit.spec.ts",
  "  ● Console",
  "",
  "    console.error",
  "      Warning: Each child in a list should have a unique key prop.",
  "",
  "  ● Warning: Each child in a list should have a unique key prop.",
  "",
  "      at ProductList (apps/user-ui/src/product-list.tsx:12:9)",
  "",
  "  ● the seller ledger › credits the chargeback once, and a second pass writes nothing",
  "",
  "    expect(received).toBe(expected)",
  "",
  "      at Object.<anonymous> (tests/integration/seller-ledger-legacy-chargeback-credit.spec.ts:40:5)",
  "",
  "Tests:       1 failed, 12 passed, 13 total",
].join("\n");

describe("a complaint is not a case", () => {
  it("names the real case under a console complaint instead of the complaint", () => {
    const cases = annotationsFor(complaintAboveFailure, "jest", PARSER_ONLY).filter((item: Found) => item.kind === "case");
    expect(cases.map((item: Found) => item.name)).toEqual([
      "the seller ledger › credits the chargeback once, and a second pass writes nothing",
    ]);
  });

  // The measured shapes: jest's teardown complaint, its worker-exit and did-not-exit lines, a
  // Node experimental warning, and a React key warning. Each is printed at the header indent with
  // no console block above it, so indentation cannot reject them and no word list can know the
  // next one. What rejects them is that no failure body follows: a case header is a header
  // because jest prints the assertion or the error under it.
  it("names none of the runner's own complaints as a case", () => {
    const complaints = [
      "Cannot log after tests are done. Did you forget to wait for something async in your test?",
      "A worker process has failed to exit gracefully and has been force exited.",
      "Jest did not exit one second after the test run has completed.",
      "ExperimentalWarning: The Fetch API is an experimental feature.",
      "Each child in a list should have a unique key prop.",
    ];
    for (const complaint of complaints) {
      const log = ["FAIL tests/unit/c.spec.ts", `  ● ${complaint}`, "", "Tests: 1 failed, 0 passed, 1 total"].join("\n");
      const found = annotationsFor(log, "jest", PARSER_ONLY);
      expect(found.filter((item: Found) => item.kind === "case")).toEqual([]);
      expect(found.some((item: Found) => (item.name ?? "").includes(complaint.slice(0, 20)))).toBe(false);
    }
  });

  it("names a repeated case once when the body is there both times", () => {
    // Jest prints the failing case again in its closing summary. That repeat is bare, and a bare
    // header is now correctly not a case - so the dedupe path is exercised here with a synthetic
    // log where the case really does carry a body twice, rather than by bending the fixture that
    // claims to be a real log.
    const repeated = [
      "FAIL tests/unit/g.spec.ts",
      "  ● the sweep retries a locked row",
      "",
      "    expect(received).toBe(expected)",
      "",
      "      at Object.<anonymous> (tests/unit/g.spec.ts:42:11)",
      "",
      "  ● the sweep retries a locked row",
      "",
      "    expect(received).toBe(expected)",
      "",
      "Tests: 1 failed, 0 passed, 1 total",
    ].join("\n");
    const cases = annotationsFor(repeated, "jest", PARSER_ONLY).filter((item: Found) => item.kind === "case");
    expect(cases.map((item: Found) => item.name)).toEqual(["the sweep retries a locked row"]);
  });

  it("does not name a bullet that follows a blank line inside a console block", () => {
    // The shape real logs print: jest's block header, then the logged text as a bullet at the
    // header indent after a blank line, then the next bullet the same way. Neither has a failure
    // body, and neither is a case.
    const loggedBullets = [
      "FAIL tests/unit/e.spec.ts",
      "  ● Console",
      "",
      "  ● Cannot log after tests are done. Did you forget to wait for something async in your test?",
      "",
      "  ● A worker process has failed to exit gracefully and has been force exited.",
      "",
      "Tests: 1 failed, 0 passed, 1 total",
    ].join("\n");
    const found = annotationsFor(loggedBullets, "jest", PARSER_ONLY);
    expect(found.filter((item: Found) => item.kind === "case")).toEqual([]);
  });

  it("still names a genuine failure whose body is a stack rather than an expectation", () => {
    // The risk the lookahead creates in the other direction: dropping a real case name. A thrown
    // error prints its stack, sometimes with no expectation line at all, and that is a case.
    const thrown = [
      "FAIL tests/unit/f.spec.ts",
      "  ● the sweep retries a locked row",
      "",
      "      at Object.<anonymous> (tests/unit/f.spec.ts:42:11)",
      "",
      "Tests: 1 failed, 0 passed, 1 total",
    ].join("\n");
    const cases = annotationsFor(thrown, "jest", PARSER_ONLY).filter((item: Found) => item.kind === "case");
    expect(cases.map((item: Found) => item.name)).toEqual(["the sweep retries a locked row"]);
  });

  it("does not name a two-space bullet with no failure body under it", () => {
    // The new rule on its own: the line is at the header indent, matches no complaint shape, and
    // has nothing under it. Only the failure-body lookahead can reject it.
    const noBody = [
      "FAIL tests/unit/d.spec.ts",
      "  ● the row is still pending after the sweep",
      "",
      "  ● a second bullet with no body either",
      "",
      "Tests: 1 failed, 0 passed, 1 total",
    ].join("\n");
    const found = annotationsFor(noBody, "jest", PARSER_ONLY);
    expect(found.filter((item: Found) => item.kind === "case")).toEqual([]);
  });

  it("keeps a bullet inside a console block out of the case list, whatever its text", () => {
    // The shape that only the block tracking can reject: the logged line sits at exactly two
    // spaces, so the header regex matches it, and its text matches none of the complaint shapes,
    // so the shape rule cannot reject it either. What rejects it is that the line is inside a
    // console block - the block's body is jest's own `console.<method>` line. Delete the
    // tracking and this line is named as a case again.
    const bulletInsideBlock = [
      "FAIL tests/integration/b.spec.ts",
      "  ● Console",
      "",
      "  ● Each child in a list should have a unique key prop.",
      "",
      "      at ProductList (apps/user-ui/src/product-list.tsx:12:9)",
      "",
      "Tests:       1 failed, 0 passed, 1 total",
    ].join("\n");
    const found = annotationsFor(bulletInsideBlock, "jest", PARSER_ONLY);
    expect(found.filter((item: Found) => item.kind === "case").map((item: Found) => item.name)).toEqual([]);
    expect(found.some((item: Found) => /unique key prop/.test(item.name))).toBe(false);
  });

  it("never treats a complaint-shaped line as a header, at either indent", () => {
    // Two spaces with no console block around it, and four spaces, which is inside a console
    // body by the old rule. Neither is a case, and the failure the run reported is still named
    // by the spec rather than by a guess.
    const complaintsOnly = [
      "FAIL tests/integration/a.spec.ts",
      "    ● Warning: four spaces is a console body, never a header",
      "",
      "  ● Warning: two spaces is the header indent, and this is still a complaint",
      "",
      "Tests:       1 failed, 0 passed, 1 total",
    ].join("\n");
    const found = annotationsFor(complaintsOnly, "jest", PARSER_ONLY);
    const cases = found.filter((item: Found) => item.kind === "case");
    expect(cases.map((item: Found) => item.name)).toEqual([]);
    expect(found.some((item: Found) => /Warning/.test(item.name))).toBe(false);
  });

  it("names a case whose own name begins with a complaint word, when it carries a body", () => {
    // The word list exists to skip the runner's complaints, and it was applied to every header
    // before the body check - so a real failing case whose name begins "error:" was reported as an
    // unnamed file. A case header is a header because jest prints the assertion under it, and that
    // decision does not depend on what the case is called.
    const log = [
      "FAIL tests/unit/seller.spec.ts",
      "  ● error: names the seller, and not the buyer",
      "",
      "    expect(received).toBe(expected)",
      "",
      "    Expected: \"seller\"",
      "    Received: \"buyer\"",
      "",
      "Tests:       1 failed, 0 passed, 1 total",
    ].join("\n");
    const found = annotationsFor(log, "jest", PARSER_ONLY);
    const cases = found.filter((item: Found) => item.kind === "case");
    expect(cases.map((item: Found) => item.name)).toEqual(["error: names the seller, and not the buyer"]);
    expect(cases[0].file).toBe("tests/unit/seller.spec.ts");
  });

  it("still skips a complaint inside a console block, which is what the word list is left for", () => {
    // Inside a console block an expectation line ends the block and the bullet above it becomes a
    // case - so the word list is the only thing that keeps a complaint there from being named. It
    // is inert everywhere else now, and a later edit could delete it with the suite green unless
    // this shape is pinned.
    const log = [
      "FAIL tests/unit/seller.spec.ts",
      "  ● Console",
      "",
      "  ● error: the fetch failed and the seller was told",
      "",
      "    expect(received).toBe(expected)",
      "",
      "    Expected: 200",
      "    Received: 500",
      "",
      "Tests:       1 failed, 0 passed, 1 total",
    ].join("\n");
    const found = annotationsFor(log, "jest", PARSER_ONLY);
    expect(found.filter((item: Found) => item.kind === "case")).toEqual([]);
  });

  it("says the spec failed and names no case rather than guessing one", () => {
    // The honest direction: an output this annotator cannot read costs a reader one look at the
    // log, and a plausible-looking wrong name costs them a search for a case nobody wrote.
    const found = annotationsFor(
      ["FAIL tests/integration/a.spec.ts", "  ● Warning: nothing here is a case", "", "Tests: 1 failed, 0 passed, 1 total"].join("\n"),
      "jest",
      PARSER_ONLY,
    );
    const { lines, cases } = render(found);
    expect(cases).toBe(1);
    expect(lines).toContain(
      "::error file=tests/integration/a.spec.ts::this spec failed and its output named no failing case this annotator can read, so read the step log rather than looking for a case with this name",
    );
  });
});

describe("the flows runner's output", () => {
  it("names each failing flow with the reason it gave", () => {
    const { lines } = render(annotationsFor(flowsLog(), "flows"));
    expect(lines).toEqual([
      "::error::seed the shop and its products: GET /api/get-shop-details answered 500",
      "::error::refund reconcile: the marker moved but the ledger row did not",
      "::error::charge.refunded: the signed event was accepted and nothing was written: 0 rows",
    ]);
  });
});

describe("the step that failed before any case ran", () => {
  it("says the log is missing instead of naming a case", () => {
    const printed = capture(["--log", join(FIXTURES, "does-not-exist.log"), "--flavour", "jest"]);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain("::warning::no captured output");
    expect(printed[0]).toContain("a harness failure, not a named case");
  });

  it("says so when the log exists and names nothing", () => {
    const printed = capture(["--log", join(FIXTURES, "integration.log"), "--flavour", "flows"]);
    expect(printed).toEqual([
      "::error::the flows step failed and its output named no failing case; either the harness failed before the suite ran, or a case failed without printing a name this annotator can read - the step log has the reason.",
    ]);
  });

  it("prints a warning rather than a case when no log path is given", () => {
    expect(capture(["--flavour", "jest"])).toEqual([
      "::warning::name-failing-cases: no --log path given, so nothing was read",
    ]);
  });
});

describe("a run that passed", () => {
  const passedLog = () => readFileSync(join(FIXTURES, "integration-passed.log"), "utf8");

  it("says nothing about a step that was green", () => {
    // The defect this replaced: the naming step ran on `failure()`, so a flows-only failure fed
    // a passing integration log to the jest flavour and the run page got "Tests: 203 passed" as
    // an error plus "the jest step failed and named no failing case" - two false statements
    // about a green step, on the commonest red this job has.
    const printed = capture(["--log", join(FIXTURES, "integration-passed.log"), "--flavour", "jest"]);
    expect(printed.filter((line) => line.startsWith("::error"))).toEqual([]);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain("::warning::");
    expect(printed[0]).toContain("shows no failing case");
    expect(printed[0]).toContain("Tests: 203 passed, 203 total");
  });

  it("names no case out of a captured console block", () => {
    // `● this line is text a test printed` sits inside a console block, indented six spaces. A
    // header is indented exactly two, which is what separates them.
    const cases = annotationsFor(passedLog(), "jest", PARSER_ONLY).filter((item: Found) => item.kind === "case");
    expect(cases).toEqual([]);
  });

  it("does not print a passing summary as a finding", () => {
    const { lines } = render(annotationsFor(passedLog(), "jest", PARSER_ONLY));
    expect(lines).toEqual([]);
  });
});

describe("a case whose name starts with Console", () => {
  it("is still named, because only the bare header is a console block", () => {
    const log = "FAIL tests/unit/x.spec.ts\n  ● Console output is escaped in the annotation body\n\n    expect(1).toBe(2)\n";
    const cases = annotationsFor(log, "jest", PARSER_ONLY).filter((item: Found) => item.kind === "case");
    expect(cases).toHaveLength(1);
    expect(cases[0].name).toBe("Console output is escaped in the annotation body");
  });
});

describe("the annotation body", () => {
  it("escapes the characters GitHub reads as escapes", () => {
    const found = [{ kind: "case", name: "a flow", why: "50% of rows, then\nthe next line" }];
    expect(render(found).lines).toEqual(["::error::a flow: 50%25 of rows, then%0Athe next line"]);
  });

  it("stops at 25 named cases and says how many it left", () => {
    const found = Array.from({ length: 30 }, (_, index) => ({ kind: "case", name: `flow ${index}` }));
    const { lines, cases } = render(found);
    expect(cases).toBe(30);
    expect(lines).toHaveLength(26);
    expect(lines[25]).toContain("5 more failing case(s)");
  });
});

describe("the identity gate's refusal", () => {
  // The gate prints the commit, what is wrong with it, and the command that sets both fields.
  // Only the first two belong on the run page: the command is the repair, and an annotation is
  // a sentence about what broke. The problem line is the gate's own text, copied from a real
  // refusal on 2026-12-15 (4435a797, a commit whose committer was GitHub's); the header and the
  // count are the shape a landing range prints. That refusal's page said only "Process completed
  // with exit code 1".
  const refusal = [
    "check-commit-identity: 1 of 1 commit(s) in 739fd5f3..be1ba5e4 refused",
    "  be1ba5e4 refunds: the drain excludes only the orders a case still owns (#1828)",
    '    - committer is "GitHub <noreply@github.com>", must be "Zeyad\\x20\\x20Ali <dght839@gmail.com>"',
    "Fix with the four variables on one amend, which sets both fields at once:",
    "  GIT_AUTHOR_NAME='Zeyad  Ali' GIT_AUTHOR_EMAIL=dght839@gmail.com \\",
  ].join("\n");

  it("names the commit and the field that is wrong", () => {
    const { lines } = render(annotationsFor(refusal, "identity", PARSER_ONLY));
    expect(lines[0]).toContain("be1ba5e4 refunds: the drain excludes only the orders a case still owns (#1828)");
    expect(lines[0]).toContain("committer is");
  });

  // Row 4503, the sibling of the unit-summary reader's row 4494: the log is the step's whole
  // printed output, so a spec that prints a sample failure block prints a FAIL line for a file that
  // has never existed. The annotator reported three failures master did not have and cost an hour.

  it("does not report a FAIL line for a spec this tree does not have", () => {
    const log = [
      "FAIL tests/unit/source-pin-admin-sellers.spec.ts",
      "  ● source pins: the admin sellers controller reads the value it prints",
      "",
      "    expect(received).toContain(expected)",
      "",
      "FAIL tests/unit/name-failing-cases.spec.ts",
      "  ● a real case",
      "",
      "    expect(received).toBe(expected)",
      "",
      "Tests:       2 failed, 10 passed, 12 total",
    ].join("\n");
    const found = annotationsFor(log, "jest", { root: ROOT });
    const cases = found.filter((item: Found) => item.kind === "case");
    expect(cases.map((item: any) => item.file)).toEqual(["tests/unit/name-failing-cases.spec.ts"]);
    const dropped = found.find((item: any) => item.kind === "dropped") as any;
    expect(dropped.names).toEqual(["tests/unit/source-pin-admin-sellers.spec.ts"]);
  });

  it("says on the page which name it dropped, so a reader is told what it did not report", () => {
    const log = [
      "FAIL tests/unit/source-pin-admin-sellers.spec.ts",
      "  ● source pins: the admin sellers controller reads the value it prints",
      "",
      "    expect(received).toContain(expected)",
      "",
      "Tests:       1 failed, 10 passed, 11 total",
    ].join("\n");
    const at = join(tmpdir(), "name-failing-cases-dropped.log");
    writeFileSync(at, log);
    const printed = capture(["--log", at, "--flavour", "jest"]);
    const text = printed.join("\n");
    // The page's promise is this line: without it the reader is told nothing about what was left
    // out, and the block can be deleted with every other case still green.
    expect(text).toContain("1 FAIL line(s) in");
    expect(text).toContain("tests/unit/source-pin-admin-sellers.spec.ts");
    expect(text).not.toContain("::error file=tests/unit/source-pin-admin-sellers");
  });

  it("prints no error line for a spec it dropped", () => {
    const log = [
      "FAIL tests/unit/source-pin-admin-sellers.spec.ts",
      "  ● source pins: the admin sellers controller reads the value it prints",
      "",
      "    expect(received).toContain(expected)",
      "",
      "Tests:       1 failed, 10 passed, 11 total",
    ].join("\n");
    const found = annotationsFor(log, "jest", { root: ROOT });
    expect(found.filter((item: Found) => item.kind === "case")).toEqual([]);
    const { lines } = render(found);
    expect(lines.join("\n")).not.toContain("source-pin-admin-sellers");
  });

  it("carries the gate's own count as one line", () => {
    const { lines } = render(annotationsFor(refusal, "identity", PARSER_ONLY));
    expect(lines[1]).toContain("1 of 1 commit(s) in 739fd5f3..be1ba5e4 refused");
  });

  it("keeps the repair command off the run page", () => {
    const { lines } = render(annotationsFor(refusal, "identity", PARSER_ONLY));
    expect(lines.join("\n")).not.toContain("GIT_AUTHOR_NAME");
  });

  it("names a range it could not read rather than a step that failed for no reason", () => {
    const unreadable = "check-commit-identity: cannot read the range 739fd5f3..be1ba5e4: bad revision";
    const { lines, cases } = render(annotationsFor(unreadable, "identity"));
    expect(cases).toBe(1);
    expect(lines[0]).toContain("cannot read the range");
  });
});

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
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Found = { kind: string; file?: string; name: string; why?: string };

const { annotationsFor, render, main } = require("../../scripts/name-failing-cases") as {
  annotationsFor: (text: string, flavour: string) => Found[];
  render: (found: Found[]) => { lines: string[]; cases: number };
  main: (argv: string[]) => number;
};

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
    const cases = annotationsFor(jestLog(), "jest").filter((item: Found) => item.kind === "case");
    expect(cases).toHaveLength(2);
    expect(cases[0].name).toBe(
      "a chargeback debit keyed per order › credits it once its order has one won dispute, and a second pass writes nothing",
    );
    expect(cases[1].name).toBe(
      "a chargeback debit keyed per order › writes nothing while its dispute is still open, and keeps the row counted",
    );
  });

  it("attaches the spec file to each case, and not a console block", () => {
    const cases = annotationsFor(jestLog(), "jest").filter((item: Found) => item.kind === "case");
    for (const item of cases) {
      expect(item.file).toBe("tests/integration/seller-ledger-legacy-chargeback-credit.spec.ts");
    }
    expect(cases.some((item: Found) => /console/i.test(item.name))).toBe(false);
  });

  it("carries jest's own count as one line", () => {
    const { lines } = render(annotationsFor(jestLog(), "jest"));
    expect(lines).toContain("::error::Tests: 8 failed, 195 passed, 203 total");
    expect(lines.filter((line) => line.startsWith("::error file="))).toHaveLength(2);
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
      "::error::the flows step failed and its output named no failing case; read it as a harness failure rather than a test failure.",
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
    const cases = annotationsFor(passedLog(), "jest").filter((item: Found) => item.kind === "case");
    expect(cases).toEqual([]);
  });

  it("does not print a passing summary as a finding", () => {
    const { lines } = render(annotationsFor(passedLog(), "jest"));
    expect(lines).toEqual([]);
  });
});

describe("a case whose name starts with Console", () => {
  it("is still named, because only the bare header is a console block", () => {
    const log = "FAIL tests/unit/x.spec.ts\n  ● Console output is escaped in the annotation body\n\n    expect(1).toBe(2)\n";
    const cases = annotationsFor(log, "jest").filter((item: Found) => item.kind === "case");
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
    const { lines } = render(annotationsFor(refusal, "identity"));
    expect(lines[0]).toContain("be1ba5e4 refunds: the drain excludes only the orders a case still owns (#1828)");
    expect(lines[0]).toContain("committer is");
  });

  it("carries the gate's own count as one line", () => {
    const { lines } = render(annotationsFor(refusal, "identity"));
    expect(lines[1]).toContain("1 of 1 commit(s) in 739fd5f3..be1ba5e4 refused");
  });

  it("keeps the repair command off the run page", () => {
    const { lines } = render(annotationsFor(refusal, "identity"));
    expect(lines.join("\n")).not.toContain("GIT_AUTHOR_NAME");
  });

  it("names a range it could not read rather than a step that failed for no reason", () => {
    const unreadable = "check-commit-identity: cannot read the range 739fd5f3..be1ba5e4: bad revision";
    const { lines, cases } = render(annotationsFor(unreadable, "identity"));
    expect(cases).toBe(1);
    expect(lines[0]).toContain("cannot read the range");
  });
});

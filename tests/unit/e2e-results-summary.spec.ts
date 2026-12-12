// The e2e summary's three states, and the count that keeps them apart.
//
// Why this needs a spec: the change it guards is a reporting change, and a reporting change is
// exactly the kind that cannot fail. A row that says "pinned, not coverage" while the footer
// still counts it as a pass would read as fixed and be the same lie one line lower down - so the
// cases here are about the count as much as the row.
//
// What it does not cover: whether the e2e run passes its checks, which only the flows job can
// say, and whether a check is correctly marked pinned - that is a reading of each check's own
// comment, and the coupon-claim check carries the reason it is pinned beside the call.
import { resultLine, resultLines, footerLine, summaryLines } from "../../tests/e2e/results-summary";
const { runCheck } = require("../../tests/e2e/check-runner");

const pass = { name: "a flow that passes", ok: true };
const pinned = { name: "a flow that pins loose behaviour", ok: true, pinned: "the register row for it" };
const failure = { name: "a flow that fails", ok: false, why: "expected 1, got 2" };

describe("the e2e summary tells a pinned check apart from a pass", () => {
  it("reads a pass as a pass", () => {
    expect(resultLine(pass)).toBe("| a flow that passes | pass |");
  });

  it("never reads a pinned check as a pass, and names what it is pinned to", () => {
    expect(resultLine(pinned)).toBe(
      "| a flow that pins loose behaviour | pinned, not coverage: the register row for it |",
    );
    expect(resultLine(pinned)).not.toContain("| pass |");
  });

  it("keeps a failure a failure even if it was marked pinned", async () => {
    // Through the runner the e2e suite actually uses, not a shape made up here: the stale path is
    // a pinned check whose loose behaviour is gone, which throws inside runCheck. If that recorded
    // a pinned pass, the whole third state would be a permanent excuse.
    const results: any[] = [];
    const logged: string[] = [];
    const recorded = await runCheck(results, "a pinned check that goes stale", async () => {
      throw new Error("the cap now holds, so this check is stale");
    }, { pinned: "the register row for it" }, (line: string) => logged.push(line));
    expect(recorded.ok).toBe(false);
    expect(results).toEqual([{ name: "a pinned check that goes stale", ok: false, why: "the cap now holds, so this check is stale" }]);
    expect(logged).toEqual(["FAIL a pinned check that goes stale: the cap now holds, so this check is stale"]);
    expect(resultLine(results[0])).toBe("| a pinned check that goes stale | FAIL: the cap now holds, so this check is stale |");
    expect(footerLine(results)).toBe("0 check(s) passed, 0 pinned to today's behaviour and not counted as coverage, 1 failed.");
  });

  it("records a pinned check that holds as pinned, and says so where a reader looks", async () => {
    const results: any[] = [];
    const logged: string[] = [];
    await runCheck(results, "a pinned check that holds", async () => {}, { pinned: "the register row for it" }, (line: string) => logged.push(line));
    expect(results).toEqual([{ name: "a pinned check that holds", ok: true, pinned: "the register row for it" }]);
    expect(logged).toEqual(["PINNED a pinned check that holds (not coverage: the register row for it)"]);
    expect(footerLine(results)).toBe("0 check(s) passed, 1 pinned to today's behaviour and not counted as coverage, 0 failed.");
  });

  it("counts passes, pinned checks and failures apart, and puts pinned outside the passes", () => {
    expect(footerLine([pass, pass, pinned, failure])).toBe(
      "2 check(s) passed, 1 pinned to today's behaviour and not counted as coverage, 1 failed.",
    );
  });

  it("writes the header once and the footer last", () => {
    const lines = summaryLines([pass, pinned]);
    expect(lines.slice(0, 2)).toEqual(["| Flow | Result |", "| --- | --- |"]);
    expect(lines[lines.length - 1]).toBe(
      "1 check(s) passed, 1 pinned to today's behaviour and not counted as coverage, 0 failed.",
    );
  });

  it("can omit the header, because the first phase to write it owns it", () => {
    expect(summaryLines([pass], { header: false })[0]).toBe("| a flow that passes | pass |");
    expect(summaryLines([pass], { footer: false }).slice(-1)).toEqual(["| a flow that passes | pass |"]);
  });

  it("escapes a pipe in a name or a reason rather than breaking the table", () => {
    expect(resultLine({ name: "a | b", ok: false, why: "x | y" })).toBe("| a / b | FAIL: x / y |");
    expect(resultLines([pass]).length).toBe(1);
  });
});

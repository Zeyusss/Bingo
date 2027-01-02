/**
 * @jest-environment node
 */
// Row 4353. `scripts/check-paused-empty-arms.js` reads the react-query files and prints a clean count,
// and a file that carries an empty arm and fetches another way was not in that population and not in
// the sentence either: "0 findings across 73 react-query files" read as a claim about the code when it
// was a claim about 73 files. The reconciliation page is the instance - a manual fetch with a
// `useState` loading flag, outside the population by construction, and named in the sweep this guard
// was partly written for.
//
// The guard now names the set it did not read: recorded entries with their reason, and the rest by
// name, so a reader sees what the count is a count of. The cases below drive the script rather than
// reading it, because the thing under test is the sentence it prints.
import { spawnSync } from "node:child_process";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const GUARD = path.join(ROOT, "scripts/check-paused-empty-arms.js");

const runGuard = () => {
  const result = spawnSync(process.execPath, [GUARD, "--json"], { cwd: ROOT, encoding: "utf8" });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as {
    reactQueryFiles: number;
    findings: number;
    outsidePopulation: number;
    outsidePaths: string[];
    outsideUnrecorded: string[];
  };
};

describe("the paused-empty-arms guard's population", () => {
  it("names the reconciliation page outside its population, with the reason it cannot be paused", () => {
    // The file the row is about: it carries an empty arm at `!loading && !error && rows.length === 0`
    // and it is not react-query, so the guard does not read it. Being named is not the same as being
    // recorded - the recorded list is the one that says why the silence is acceptable - so both halves
    // are asserted here.
    const report = runGuard();

    expect(report.outsidePaths).toContain("apps/admin-ui/src/app/dashboard/reconciliation/page.tsx");
    expect(report.outsideUnrecorded).not.toContain("apps/admin-ui/src/app/dashboard/reconciliation/page.tsx");
  });

  it("names a file nobody has decided about on the unrecorded line, not only the recorded one", () => {
    // The branch a file "nobody has decided about" depends on. The first version asserted only that the
    // reconciliation page was NOT in this list, which passes whether the branch works or reports nothing
    // at all - so a reviewer forced `outsideUnrecorded` to `[]` and the suite stayed green. This case
    // asserts a specific unrecorded path by name, which reds under exactly that mutation.
    const report = runGuard();

    expect(report.outsideUnrecorded.length).toBeGreaterThan(0);
    expect(report.outsideUnrecorded).toContain("apps/admin-ui/src/app/dashboard/abandoned-carts/page.tsx");
  });

  it("still reads the react-query files it always read, so the population did not shrink", () => {
    // The control: the guard's own count is unchanged by this cut. A population that grew by taking
    // files away from the react-query set would be the same defect with a better sentence.
    const report = runGuard();

    // 77 since the admin activity page: it reads the audit trail with useQuery and its empty arm asks
    // the predicate, so it joined the population rather than being exempt from it - the same shape
    // `ShippingZonesCard` brought at 76, `PayoutDestinationHoldCard` at 75 and `WithdrawalsOpenCard`
    // at 74. The number moves with the file that joined the population, which is what this control
    // exists to make visible.
    expect(report.reactQueryFiles).toBe(77);
    expect(report.findings).toBe(0);
    expect(report.outsidePopulation).toBeGreaterThan(0);
  });
});

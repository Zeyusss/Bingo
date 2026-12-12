// What a tracked run records, decided in one place.
//
// trackedRun used to record Success for every body that returned without throwing. A body
// that catches a failure per item keeps itself from throwing, so a run that failed every
// item it touched still recorded Success - and a reader of the dashboard had no way to
// tell that apart from a run with nothing to do (row 669).
//
// The rule is that a body which handles failures itself says how many it handled, and
// absent stays absent: the ten jobs that report no count keep the status they had.
import { jobRunStatusOf } from "../../apps/order-service/src/jobs/job-run-status";

describe("jobRunStatusOf", () => {
  it("leaves a body that reports no count at Success", () => {
    // Not "zero failures": no claim. Changing this would flip ten jobs at once.
    expect(jobRunStatusOf({})).toBe("Success");
    expect(jobRunStatusOf({ details: { scanned: 0 } })).toBe("Success");
  });

  it("keeps a run that reported no failures at Success", () => {
    expect(jobRunStatusOf({ failed: 0, details: { scanned: 12, confirmed: 3 } })).toBe("Success");
  });

  it("records Failed when the body says something failed", () => {
    expect(jobRunStatusOf({ failed: 1 })).toBe("Failed");
    expect(jobRunStatusOf({ failed: 40, details: { scanned: 40 } })).toBe("Failed");
  });
});

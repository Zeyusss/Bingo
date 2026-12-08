// The repair pass has to be scheduled, and nothing pinned that it is.
//
// Every other test drives repairSellerLedger directly, so dropping the import in
// main.ts - or the scheduleJob wrapper, or the job-run record - left the whole suite at
// baseline while the sweep stopped running in production. A shape without wiring is not
// coverage. This is a source pin, the same shape as
// tests/unit/recovery-sweep-wiring.spec.ts and tests/unit/trust-proxy-wiring.spec.ts,
// because driving the schedule itself needs the job runtime, the cron lock and redis.
import { readFileSync } from "fs";
import { join } from "path";

const read = (path: string) => readFileSync(join(__dirname, path), "utf8");

const mainSource = read("../../apps/order-service/src/main.ts");
const scheduleSource = read("../../apps/order-service/src/jobs/seller-ledger-repair.schedule.ts");

describe("the seller ledger repair sweep", () => {
  it("is imported by the service entrypoint", () => {
    expect(mainSource).toContain("./jobs/seller-ledger-repair.schedule");
  });

  it("takes the cron lock before it sweeps", () => {
    const lockAt = scheduleSource.indexOf("await acquireCronLock(");
    const sweepAt = scheduleSource.indexOf("await repairSellerLedger()");
    expect(lockAt).toBeGreaterThan(-1);
    expect(sweepAt).toBeGreaterThan(-1);
    expect(lockAt).toBeLessThan(sweepAt);
  });

  it("records the run it made, with the counters the pass returns", () => {
    expect(scheduleSource).toContain('scheduleJob("seller-ledger-repair"');
    expect(scheduleSource).toContain('recordJobRun("seller_ledger_repair"');
    // The counters are the only record of what a sweep examined and repaired, so the
    // run record has to carry them rather than a bare success.
    expect(scheduleSource).toContain("details: result");
  });
});

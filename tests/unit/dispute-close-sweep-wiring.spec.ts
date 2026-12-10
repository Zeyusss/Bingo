// The sweep's report has to say what it completed, and nothing pinned that it does.
//
// A run record carrying only a status is the same record for a sweep that completed nothing
// and for a sweep that could not see the rows: both read Success, both show no work. The line
// that separates them is the counts, and the counts only help if every record and every log
// line carries them - so this is a source pin, like seller-ledger-repair-wiring.spec.ts,
// because driving the schedule itself needs the job runtime, the cron lock and redis.
import { readFileSync } from "fs";
import { join } from "path";

const read = (path: string) => readFileSync(join(__dirname, path), "utf8");

const scheduleSource = read("../../apps/order-service/src/jobs/dispute-close-sweep.schedule.ts");
const sweepSource = read("../../apps/order-service/src/utils/chargeback-close-sweep.ts");

describe("the dispute close sweep's run record", () => {
  it("carries the counts on every record it writes, success or failure", () => {
    const records = scheduleSource.match(/recordJobRun\(/g)?.length ?? 0;
    const summaries = scheduleSource.match(/summary: describeDisputeSweep\(result\)/g)?.length ?? 0;
    // Three records: the Failed run that could not look, the Success run, and the catch. The
    // catch is the one with no result in hand, and it says why instead.
    expect(records).toBe(3);
    expect(summaries).toBe(2);
    expect(scheduleSource).toContain("describeDisputeSweep(result)");
  });

  it("logs the counts through one wording, so the line and the record cannot disagree", () => {
    // The sentence is built once. A second hand-rolled line would drift from the record the
    // first time either changed, which is how a dashboard and a log end up telling different
    // stories about the same run.
    expect(sweepSource).toContain("export const describeDisputeSweep");
    expect(sweepSource).toContain("log.info(`[dispute-close-sweep] ${describeDisputeSweep(result)}`)");
    expect(sweepSource.match(/completed \$\{/g)?.length ?? 0).toBe(1);
  });
});

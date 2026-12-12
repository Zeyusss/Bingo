// The receipt sweep's page is one exported query, and the job has to use it.
//
// Reverting the job to its old inline where - no orderBy, no bound - leaves
// optional-column-filters.spec.ts green, because that spec pins the clause the
// util builds and nothing pins that the job calls it. A shape without wiring is
// not coverage: the starvation this fixes was in the job's read, not in the util
// that describes it.
//
// Driving the job itself needs the cron lock and the schedule wrapper, so this is
// a source pin, the same shape as tests/unit/trust-proxy-wiring.spec.ts. It is the
// proportionate answer for a job whose only defect was which query it ran.
import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(
  join(__dirname, "../../apps/order-service/src/jobs/order-lifecycle.job.ts"),
  "utf8",
);

/** The receipt job's own block: from its definition to the next scheduled job. */
const receiptJobSource = () => {
  const start = source.indexOf("const confirmDeliveredReceiptsJob");
  expect(start).toBeGreaterThan(-1);
  // The job's own definition begins with scheduleJob(, so the block ends at the
  // NEXT one, not the first one after start.
  const own = source.indexOf("scheduleJob(", start);
  const next = own === -1 ? -1 : source.indexOf("scheduleJob(", own + 1);
  return source.slice(start, next === -1 ? undefined : next);
};

describe("the COD receipt sweep", () => {
  it("reads its page through receiptSweepQuery instead of an inline where", () => {
    const body = receiptJobSource();
    expect(body).toContain("...receiptSweepQuery()");
    // The two things the inline version got wrong: an unbounded take, and a page
    // with no order at all.
    expect(body).not.toContain("take: 100");
    expect(body).not.toContain("deliveryStatus: 'Delivered'");
  });

  // The run record is decided from the sweep's own counts. This is a source pin, in the
  // same spirit as the one above: driving the job needs the cron lock, the schedule
  // wrapper and a database, and the defect was in what the body returned, not in a
  // branch. The pure rule the counts feed is covered by job-run-status.spec.ts; what is
  // pinned here is that this job reports to it - that the variable the per-order catch
  // increments is the one the return carries, so reverting the return to `{}` reds.
  it("reports the counts its run record is decided from", () => {
    const body = receiptJobSource();
    expect(body).toContain("let failed = 0;");
    // The per-order catch is what kept the body from throwing; it is now also a count.
    expect(body).toMatch(/catch \(orderError\) \{\s*failed \+= 1;/);
    // A reminder whose send failed is a failure to report, not a quiet retry.
    expect(body).toMatch(/failed \+= 1;\s*logger\.error\(\s*`\[order-lifecycle\] Receipt reminder/);
    expect(body).toContain("details: { scanned: candidates.length, confirmed, reminded, failed }");
    expect(body).toContain("      failed,\n    };");
    expect(body).not.toMatch(/return \{\};/);
  });
});

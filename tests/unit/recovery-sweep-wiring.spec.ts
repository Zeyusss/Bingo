// The recovery-email sweep has to read its page through the exported query, and
// it has to count the attempt before the send.
//
// optional-column-filters.spec.ts pins the clauses those functions build, and
// nothing pins that the job calls them: reverting the read to the old unbounded
// where, or dropping the attempt claim, leaves that spec green. A shape without
// wiring is not coverage, and the two defects this fixes were both in the job's
// own body.
//
// Driving the job itself needs the cron lock, the schedule wrapper, a prisma mock
// and an SMTP mock, so this is a source pin, the same shape as
// tests/unit/trust-proxy-wiring.spec.ts. The ordering assertion is the part worth
// pinning: the claim must come before the send, or a failed send is never counted.
import { readFileSync } from "fs";
import { join } from "path";

const source = readFileSync(
  join(__dirname, "../../apps/order-service/src/jobs/order-lifecycle.job.ts"),
  "utf8",
);

/** The recovery job's own block: from its definition to the next scheduled job. */
const recoveryJobSource = () => {
  const start = source.indexOf("const sendRecoveryEmailsJob");
  expect(start).toBeGreaterThan(-1);
  // The job's own definition begins with scheduleJob(, so the block ends at the
  // NEXT one, not the first one after start.
  const own = source.indexOf("scheduleJob(", start);
  const next = own === -1 ? -1 : source.indexOf("scheduleJob(", own + 1);
  return source.slice(start, next === -1 ? undefined : next);
};

describe("the recovery-email sweep", () => {
  it("reads its page through recoveryEmailPage instead of an unbounded where", () => {
    const body = recoveryJobSource();
    // The read itself, not the whole block: the block also marks an order as sent
    // after a successful send, and that guard is not the page.
    const readStart = body.indexOf("const abandonedOrders = await prisma.orders.findMany({");
    expect(readStart).toBeGreaterThan(-1);
    const read = body.slice(readStart, body.indexOf("include:", readStart));
    expect(read).toContain("...recoveryEmailPage(cutoff)");
    expect(read).not.toContain("where:");
  });

  it("counts the attempt before the send, on the count it read", () => {
    const body = recoveryJobSource();
    const claimAt = body.indexOf("recoveryEmailClaimWhere(order.id, attempts)");
    const sendAt = body.indexOf("const sent = await sendEmail(");
    expect(claimAt).toBeGreaterThan(-1);
    expect(sendAt).toBeGreaterThan(-1);
    expect(claimAt).toBeLessThan(sendAt);
  });
});

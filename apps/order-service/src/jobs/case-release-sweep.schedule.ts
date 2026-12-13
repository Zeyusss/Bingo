// The schedule for the release sweep.
//
// Kept out of the pass for the same reason the seller ledger repair keeps its
// schedule separate: importing this file pulls in the job runtime (node-cron,
// redis, the job-run record), and a spec that drives the pass against a database
// must not start a scheduler to do it.
//
// Why this exists at all: the decision asks for the release inside its transaction
// and again after it commits, and both can be lost - the first to a concurrent
// close it cannot see, the second to a process that died in the gap. Without a
// sweep, an order in that state holds a seller's money for ever, and the guard that
// stops a double release is exactly what would stop anyone noticing.
import { scheduleJob } from "@packages/libs/lifecycle";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { releaseClosedCaseOrders, releaseSweepRunOutcome } from "../utils/case-release";

const logger = createLogger("order-service");
const LOCK_MS = 15 * 60 * 1000;

// max-gap: 30m
export const caseReleaseSweepJob = scheduleJob("case-release-sweep", "*/30 * * * *", async () => {
  // One sweep at a time. Two would be safe, because the guard is the database's,
  // but two sets of counters describing the same work is not a record anyone reads.
  if (!(await acquireCronLock("case-release-sweep", LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await releaseClosedCaseOrders();
    // A run that could not look is not a run that found nothing. It used to record
    // Success with a warning line beside it, which is the same "zero reads as fine"
    // shape the fee-repair guard was built to close: the dashboard showed a green
    // sweep every half hour while no order could be released at all.
    const outcome = releaseSweepRunOutcome(result);
    if (outcome.status === "Failed") {
      logger.error(`[case-release-sweep] ${outcome.error}`);
      await recordJobRun("case_release_sweep", {
        status: "Failed",
        startedAt,
        durationMs: Date.now() - started,
        error: outcome.error,
        details: result,
      });
      return;
    }
    if (result.released.length) {
      // The ids, because a release is money: a count alone does not let anyone check
      // that the right orders moved.
      logger.info(
        `[case-release-sweep] released ${JSON.stringify(result.released)} in ${Date.now() - started}ms`,
      );
    }
    await recordJobRun("case_release_sweep", {
      status: "Success",
      startedAt,
      durationMs: Date.now() - started,
      details: result,
    });
  } catch (error) {
    logger.error(`[case-release-sweep] Sweep failed: ${error}`);
    await recordJobRun("case_release_sweep", {
      status: "Failed",
      startedAt,
      durationMs: Date.now() - started,
      error: String(error),
    });
  }
});

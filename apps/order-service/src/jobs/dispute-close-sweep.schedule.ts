// The schedule for the dispute close sweep.
//
// Kept out of the pass itself, like the other sweeps: importing this file pulls in the job
// runtime (node-cron, redis, the job-run record), and a spec that drives
// completeDecidedDisputeWrites against a database must not start a scheduler to do it.
//
// Why this exists at all: the claim commits a closed dispute's decision before the order
// writes that decision gates, and the two things that cover a failure there - the handler's
// catch and Stripe's retry - both need the process to survive. A process that dies in the
// window leaves a decided row over orders nobody touched, and nothing else in this service
// reads that state.
import { scheduleJob } from "@packages/libs/lifecycle";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { completeDecidedDisputeWrites, describeDisputeSweep } from "../utils/chargeback-close-sweep";

const logger = createLogger("order-service");
const LOCK_MS = 15 * 60 * 1000;

export const disputeCloseSweepJob = scheduleJob("dispute-close-sweep", "*/30 * * * *", async () => {
  // One sweep at a time. Two would be safe - every write it makes is idempotent - but two
  // sets of counters describing the same repair is not a record anyone reads.
  if (!(await acquireCronLock("dispute-close-sweep", LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await completeDecidedDisputeWrites();
    if (result.problem) {
      // A run that could not look is not a run that found nothing.
      logger.error(`[dispute-close-sweep] ${result.problem}`);
      await recordJobRun("dispute_close_sweep", {
        status: "Failed",
        startedAt,
        durationMs: Date.now() - started,
        error: result.problem,
        // The counts travel with the failure: a run that could not look still says what it did
        // and did not see, so "Failed" and "Failed with nothing visible" stay apart.
        details: { ...result, summary: describeDisputeSweep(result) },
      });
      return;
    }
    if (result.completed.length) {
      // The rows, because a completion moves money: a count alone does not let anyone check
      // which closes were finished on their behalf.
      logger.info(
        `[dispute-close-sweep] completed ${JSON.stringify(result.completed)} in ${Date.now() - started}ms`,
      );
    }
    await recordJobRun("dispute_close_sweep", {
      status: "Success",
      startedAt,
      durationMs: Date.now() - started,
      // The summary line is the same sentence the log carries, so a record read on its own
      // says completed 0 and in grace 3 rather than leaving a reader to infer both from arrays.
      details: { ...result, summary: describeDisputeSweep(result) },
    });
  } catch (error) {
    logger.error(`[dispute-close-sweep] Sweep failed: ${error}`);
    await recordJobRun("dispute_close_sweep", {
      status: "Failed",
      startedAt,
      durationMs: Date.now() - started,
      error: String(error),
    });
  }
});

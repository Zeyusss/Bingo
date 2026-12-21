// The schedule for the case-photo sweep.
//
// Kept out of the pass for the reason the other schedules are: importing this file pulls in the job
// runtime (node-cron, redis, the job-run record), and a spec that drives the pass must not start a
// scheduler to do it.
//
// Once a day, at 03:00 Cairo. The interval is the rule's own granularity: retention is 120 days and
// an orphan is a photo whose case never existed, so nothing here is urgent to the hour, and a run
// that deletes from a provider cannot be undone - one pass a day keeps what a bad run could take
// reviewable in a single report. 03:00 is off-peak for the shop and the buyer both.
import { scheduleJob } from "@packages/libs/lifecycle";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { runCasePhotoSweep } from "./case-photo-sweep.job";

const logger = createLogger("order-service");
const LOCK_MS = 6 * 60 * 60 * 1000;

// max-gap: 1d
export const casePhotoSweepJob = scheduleJob(
  "case-photo-sweep",
  "0 3 * * *",
  async () => {
    // One sweep at a time. Two would delete the same objects, and the second would report a list of
    // files the first had already removed as failures.
    if (!(await acquireCronLock("case-photo-sweep", LOCK_MS))) return;
    const startedAt = new Date().toISOString();
    const started = Date.now();
    try {
      const result = await runCasePhotoSweep();
      if (result.status === "Failed") {
        // The run's own report, because the reason a delete failed is in it and nowhere else: a
        // record that said only "failed" would leave a person with nothing to read.
        logger.error(`[case-photo-sweep] ${result.error}`);
        await recordJobRun("case_photo_sweep", {
          status: "Failed",
          startedAt,
          durationMs: Date.now() - started,
          error: result.error,
          details: result.details,
        });
        return;
      }
      logger.info(`[case-photo-sweep] sweep finished in ${Date.now() - started}ms`);
      await recordJobRun("case_photo_sweep", {
        status: "Success",
        startedAt,
        durationMs: Date.now() - started,
        details: result.details,
      });
    } catch (error) {
      logger.error(`[case-photo-sweep] Sweep failed: ${error}`);
      await recordJobRun("case_photo_sweep", {
        status: "Failed",
        startedAt,
        durationMs: Date.now() - started,
        error: String(error),
      });
    }
  },
  { timezone: "Africa/Cairo" },
);

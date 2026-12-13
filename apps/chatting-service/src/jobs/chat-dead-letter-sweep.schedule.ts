// The schedule for the dead-letter sweep.
//
// The first jobs file in this service, and the shape is the one decided for every sweep in this
// repo (order-service's case-release-sweep is the model): scheduleJob from @packages/libs/lifecycle,
// a cron lock so one run happens at a time, and a job-run record that separates "could not look"
// from "found nothing". Anyone adding the next sweep here copies this file.
//
// Why it exists: a copy kept for 30 days is a liability after 30 days. The retention is only real
// if something ends it, and a sweep that failed silently would leave message content held for ever
// while the dashboard showed a green row.
import { scheduleJob } from "@packages/libs/lifecycle";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { createLogger } from "@packages/libs/logs/structured-logger";
import {
  DEAD_LETTER_JOB_ID,
  deadLetterSweepRunOutcome,
  sweepDeadLetters,
} from "../dead-letter";

const logger = createLogger("chatting-service");
const LOCK_MS = 15 * 60 * 1000;

// One run at a time, and this is the decision rather than an accident: every replica schedules its
// own tick, and acquireCronLock takes a redis claim named for the job so only one of them sweeps.
// The claim is not given back when the run ends - it expires with its 15-minute TTL, which is under
// the hourly interval, so the next tick finds it free. That is the same shape as every other
// schedule in this repo (order-service's three), and `withCronClaim` is the documented successor
// that releases at the end of the run; no job has moved to it yet, and this one follows its
// siblings rather than being the first to differ.
//
// Two replicas sweeping at once would be safe anyway, which is why the claim is enough here: the
// work is one idempotent deleteMany, so the second run deletes nothing. If redis is unreachable the
// claim fails open and both replicas sweep - still deleting nothing twice.
// max-gap: 1h
export const chatDeadLetterSweepJob = scheduleJob(DEAD_LETTER_JOB_ID, "17 * * * *", async () => {
  if (!(await acquireCronLock(DEAD_LETTER_JOB_ID, LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const result = await sweepDeadLetters(new Date(startedAt));
  const outcome = deadLetterSweepRunOutcome(result);
  if (outcome.status === "Failed") {
    logger.error(`[${DEAD_LETTER_JOB_ID}] ${outcome.error}`);
  }
  await recordJobRun(DEAD_LETTER_JOB_ID, {
    status: outcome.status,
    startedAt,
    durationMs: Date.now() - started,
    error: outcome.error,
    details: outcome.details,
  });
});

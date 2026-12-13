// The nightly replay of every order's log against its columns.
//
// Kept out of the check itself on purpose: importing this file pulls in the job
// runtime (node-cron, redis, the job-run record), and a test that wants to drive
// findProjectionDrift against a double must not start a scheduler to do it.
//
// Why it is a job and not a script on a cron somewhere else: this repo's jobs are
// registered here and imported by main.ts, they take a cross-replica lock, and
// their outcome is written where the admin dashboard reads it. A disagreement has
// to land somewhere a person looks - a nightly that fails silently is worse than
// no nightly - so a drift is recorded as a Failed run naming the orders, and the
// dashboard that already distinguishes "stopped firing" from "keeps failing" shows
// it beside the other jobs.
import { scheduleJob } from "@packages/libs/lifecycle";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { createLogger } from "@packages/libs/logs/structured-logger";
import prisma from "@packages/libs/prisma";
import { findProjectionDrift } from "../utils/order-events-replay";

const logger = createLogger("order-service");

const LOCK_MS = 30 * 60 * 1000;
// The ids in a log line are for a person to act on, so the line carries the first
// few and the count carries the rest: a backlog of drifted rows must not become an
// unreadable log entry, and the count is what tells the reader it is a backlog.
const NAMED_IN_LOG = 10;

// max-gap: 1d
export const orderEventsReplayJob = scheduleJob(
  "order-events-replay",
  // Nightly, after the refund and settlement jobs have had their evening. The
  // clock is named because a fixed hour on an unnamed clock is whatever the
  // container's timezone happens to be.
  "0 3 * * *",
  async () => {
    if (!(await acquireCronLock("order-events-replay", LOCK_MS))) return;
    const startedAt = new Date().toISOString();
    const started = Date.now();
    try {
      const { orders, compared, findings } = await findProjectionDrift(prisma);
      if (findings.length === 0) {
        await recordJobRun("order_events_replay", {
          status: "Success",
          startedAt,
          durationMs: Date.now() - started,
          details: { orders, compared, withoutEvents: orders - compared },
        });
        return;
      }
      const named = findings.slice(0, NAMED_IN_LOG).map((finding) => `${finding.orderId}:${finding.kind}`);
      // Two counts, because they are two facts. A contradiction is the log and the column
      // disagreeing about what happened. A `log-silent` row is a column no event in that
      // order's log has ever named - a row written before the chain existed, or a write that
      // recorded nothing - and calling it a disagreement asserts one the log cannot have.
      const contradicting = findings.filter(
        (finding) => finding.kind === "status" || finding.kind === "deliveryStatus",
      ).length;
      const silent = findings.filter((finding) => finding.kind === "log-silent").length;
      const summary = `${findings.length} order(s) do not match their log: ${contradicting} contradicting it, ${silent} whose log never named the column, ${findings.length - contradicting - silent} structural - ${named.join(", ")}${
        findings.length > NAMED_IN_LOG ? `, and ${findings.length - NAMED_IN_LOG} more` : ""
      }`;
      // Logged with the ids first, then recorded as a failed run: the log line is
      // for whoever is awake, the record is for whoever looks tomorrow.
      logger.error(`[order-events-replay] ${summary}`);
      await recordJobRun("order_events_replay", {
        status: "Failed",
        startedAt,
        durationMs: Date.now() - started,
        error: summary,
      });
    } catch (error) {
      await recordJobRun("order_events_replay", {
        status: "Failed",
        startedAt,
        durationMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
  { timezone: "UTC" },
);

// The schedule for the seller ledger repair pass.
//
// Kept out of the pass itself on purpose: importing this file pulls in the job
// runtime (node-cron, redis, the job-run record), and a test that wants to drive
// repairSellerLedger against a database must not start a scheduler to do it.
import { scheduleJob } from "@packages/libs/lifecycle";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { repairSellerLedger } from "./seller-ledger-repair.job";

const LOCK_MS = 15 * 60 * 1000;

// max-gap: 30m
export const sellerLedgerRepairJob = scheduleJob("seller-ledger-repair", "*/30 * * * *", async () => {
  // One instance at a time: two sweeps over the same missing row are safe, because the
  // ledger's key is the database's, but two sets of counters describing the same work
  // is not a record anyone can read.
  if (!(await acquireCronLock("seller-ledger-repair", LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await repairSellerLedger();
    await recordJobRun("seller_ledger_repair", {
      status: "Success",
      startedAt,
      durationMs: Date.now() - started,
      details: result,
    });
  } catch (error) {
    await recordJobRun("seller_ledger_repair", {
      status: "Failed",
      startedAt,
      durationMs: Date.now() - started,
      error: String(error),
    });
  }
});

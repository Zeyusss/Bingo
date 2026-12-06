// Two sweeps that keep the case record true without a person awake.
//
// 1. A seller who says nothing for 48 hours loses the case in the buyer's favour.
//    The decision goes through decideCase, so it is claimed, refunded and
//    recorded exactly like an admin's decision, and an admin can still override it
//    afterwards.
// 2. The frozen state is repaired in both directions: an order still marked frozen
//    whose case is decided or closed is released, and an open case whose order was
//    never frozen gets its freeze. That pair is what stops an order sitting frozen
//    forever behind a closed case.
// 3. A payment the webhook could not attach to an order is re-read at Stripe and
//    escalated while it still holds money - see reconciliation-queue.ts. It is
//    scheduled from this file because main.ts is held by another change tonight;
//    when that lands, moving it to a job module of its own is an import swap.
import { scheduleJob } from "@packages/libs/lifecycle";
import { randomUUID } from "crypto";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { decideCase, setFundsFrozen } from "../utils/case-decision";
import { escalateReconciliation } from "../utils/reconciliation-queue";
import {
  HELP_NOTIFY_RETRY_AFTER_MS,
  claimableHelpRequestWhere,
  helpRequestLeaseUntil,
  unnotifiedHelpRequestWhere,
  notifySellerOfHelpRequest,
} from "../utils/help-request-notify";

const logger = createLogger("order-service");

export const AUTO_DECIDE_BATCH = 25;
const LOCK_MS = 5 * 60 * 1000;
const OPEN_STATUSES = ["open", "awaiting_seller"];

/**
 * Which cases a sweep may decide. Exported as a query shape so a test can pin the
 * two conditions that matter: the seller's clock has run out, and the order's
 * money is actually held. A case whose funds are not frozen is not decided by a
 * machine.
 */
export const autoDecideWhere = (now: Date) => ({
  status: "awaiting_seller",
  adminRequestDueAt: { lte: now },
  fundsFrozenAt: { not: null },
  // A plain `decidedAt: null` matches nothing on Mongo when the column was never
  // written, which is every open case. Both arms are needed.
  AND: [{ OR: [{ decidedAt: null }, { decidedAt: { isSet: false } }] }],
});

/** Orders still marked frozen whose case is no longer open. */
export const staleFreezeWhere = () => ({
  fundsFrozenAt: { not: null },
  openCaseId: { not: null },
});

/** Open cases whose order carries no freeze. */
export const missingFreezeWhere = () => ({
  status: { in: OPEN_STATUSES },
  // Same reason as above, for both columns: an open case has usually never
  // written either field, and `null` alone would match none of them.
  AND: [
    { OR: [{ fundsFrozenAt: null }, { fundsFrozenAt: { isSet: false } }] },
    { OR: [{ decidedAt: null }, { decidedAt: { isSet: false } }] },
  ],
});

export type SweepResult = {
  runId: string;
  decided: string[];
  refused: Array<{ caseId: string; reason: string }>;
  released: string[];
  frozen: string[];
};

export const runCaseSweep = async (input: {
  prisma?: any;
  now?: Date;
  runId?: string;
  decide?: typeof decideCase;
} = {}): Promise<SweepResult> => {
  const db = input.prisma ?? prisma;
  const now = input.now ?? new Date();
  const runId = input.runId ?? randomUUID();
  const decide = input.decide ?? decideCase;
  const result: SweepResult = { runId, decided: [], refused: [], released: [], frozen: [] };

  const due = await db.order_cases.findMany({ where: autoDecideWhere(now), take: AUTO_DECIDE_BATCH });
  for (const orderCase of due) {
    // One case that throws must not take the rest of the run with it: the freeze
    // repairs below matter even when a decision cannot be made.
    const decision = await decide({
      caseId: orderCase.id,
      actorId: "system",
      actorType: "system",
      outcome: "full_refund",
      reasonCode: "seller_silent",
      // Which sweep run decided it, so a bad sweep is traceable to the run that
      // produced it rather than to "the job" in general.
      note: `sweep run ${runId}`,
      auto: true,
      now,
    }).catch((error: any) => ({
      ok: false as const,
      code: 409 as const,
      reason: "decision_threw",
      message: String(error?.message || error),
    }));
    if (decision.ok) {
      result.decided.push(orderCase.id);
      logger.info(`[case-sweep] run ${runId} decided ${orderCase.id} for the buyer after seller silence`);
    } else {
      result.refused.push({ caseId: orderCase.id, reason: decision.reason });
      logger.warning(`[case-sweep] run ${runId} left ${orderCase.id} alone: ${decision.reason}`);
    }
  }

  const stale = await db.orders.findMany({ where: staleFreezeWhere(), take: AUTO_DECIDE_BATCH });
  for (const order of stale) {
    const orderCase = await db.order_cases.findUnique({ where: { id: order.openCaseId } });
    const caseIsOpen = orderCase && OPEN_STATUSES.includes(orderCase.status) && !orderCase.decidedAt;
    if (caseIsOpen) continue;
    await setFundsFrozen({ orderId: order.id, caseId: order.openCaseId, frozen: false, now });
    result.released.push(order.id);
  }

  const missing = await db.order_cases.findMany({ where: missingFreezeWhere(), take: AUTO_DECIDE_BATCH });
  for (const orderCase of missing) {
    const order = await db.orders.findUnique({ where: { id: orderCase.orderId } });
    if (!order || order.fundsFrozenAt) continue;
    await setFundsFrozen({ orderId: order.id, caseId: orderCase.id, frozen: true, now });
    result.frozen.push(orderCase.id);
  }

  return result;
};

// Every fifteen minutes: the seller's clock is measured in hours, so a tighter
// tick buys nothing, and each run is a handful of reads when nothing is due.
export const caseSweepJob = scheduleJob("case-sweep", "*/15 * * * *", async () => {
  if (!(await acquireCronLock("case-sweep", LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await runCaseSweep();
    if (result.decided.length || result.released.length || result.frozen.length || result.refused.length) {
      logger.info(`[case-sweep] ${JSON.stringify(result)} in ${Date.now() - started}ms`);
    }
    await recordJobRun("case_sweep", {
      status: "Success",
      startedAt,
      durationMs: Date.now() - started,
      details: result,
    });
  } catch (error) {
    logger.error(`[case-sweep] Sweep failed: ${error}`);
    await recordJobRun("case_sweep", {
      status: "Failed",
      startedAt,
      durationMs: Date.now() - started,
      error: String(error),
    });
  }
});

// Every hour. A queued payment is escalated once it is an hour old, and once a
// day after that, until Stripe says the money is back or was never taken.
export const reconciliationSweepJob = scheduleJob("reconciliation-sweep", "0 * * * *", async () => {
  if (!(await acquireCronLock("reconciliation-sweep", LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await escalateReconciliation();
    if (result.settled.length || result.escalated.length) {
      logger.info(`[reconciliation-sweep] ${JSON.stringify(result)} in ${Date.now() - started}ms`);
    }
    await recordJobRun("reconciliation_sweep", {
      status: "Success",
      startedAt,
      durationMs: Date.now() - started,
      details: result,
    });
  } catch (error) {
    logger.error(`[reconciliation-sweep] Sweep failed: ${error}`);
    await recordJobRun("reconciliation_sweep", {
      status: "Failed",
      startedAt,
      durationMs: Date.now() - started,
      error: String(error),
    });
  }
});


// 4. A help request the seller was never told about is retried.
//
// The notice and the stamp are one transaction, so a failed notification leaves
// sellerNotifiedAt empty rather than claiming a notice that never went out. That
// is honest, but nothing acted on it: a seller who was never told was never told.
// This sweep is the actor. It only picks up requests older than
// HELP_NOTIFY_RETRY_AFTER_MS, so it never races the create request's own attempt.
export const HELP_NOTIFY_BATCH = 25;

export async function retryHelpRequestNotifications(now: Date = new Date()) {
  const due = await prisma.help_requests.findMany({
    where: unnotifiedHelpRequestWhere(now),
    orderBy: { createdAt: "asc" },
    take: HELP_NOTIFY_BATCH,
    select: {
      id: true,
      orderId: true,
      shopId: true,
      type: true,
      message: true,
      userId: true,
    },
  });

  const notified: string[] = [];
  const noSeller: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  for (const request of due as any[]) {
    // Claim before notifying. Two sweeps reading the same unstamped request is
    // normal - the cron lock fails open - and only the one that moves the lease
    // wins, so the seller is told once.
    const lease = helpRequestLeaseUntil(now);
    try {
      const claimed = await prisma.help_requests.updateMany({
        where: claimableHelpRequestWhere(request.id, now),
        data: { sellerNotifyLeaseUntil: lease },
      });
      if (claimed.count === 0) {
        skipped.push(request.id);
        continue;
      }
    } catch (error: any) {
      failed.push(request.id);
      logger.warning(
        `[help-notify-sweep] could not claim help request ${request.id}: ${error?.message || error}`,
      );
      continue;
    }

    try {
      const stamped = await notifySellerOfHelpRequest(prisma, {
        helpRequestId: request.id,
        orderId: request.orderId,
        shopId: request.shopId,
        type: request.type,
        text: request.message,
        userId: request.userId,
      });
      if (stamped) notified.push(request.id);
      else noSeller.push(request.id);
    } catch (error: any) {
      failed.push(request.id);
      // Hand the claim back, conditioned on the lease this run set: a release
      // that matched on the id alone would clear a lease another sweep had
      // taken in the meantime and let a third one in. Left unstamped on
      // purpose, so the next sweep tries again.
      try {
        await prisma.help_requests.updateMany({
          where: { id: request.id, sellerNotifyLeaseUntil: lease },
          data: { sellerNotifyLeaseUntil: null },
        });
      } catch (releaseError: any) {
        logger.warning(
          `[help-notify-sweep] could not release the claim on help request ${request.id}: ${releaseError?.message || releaseError}`,
        );
      }
      logger.warning(
        `[help-notify-sweep] could not tell the seller about help request ${request.id}: ${error?.message || error}`,
      );
    }
  }
  return { notified, noSeller, failed, skipped, ageMs: HELP_NOTIFY_RETRY_AFTER_MS };
}

export const helpNotifySweepJob = scheduleJob("help-notify-sweep", "*/10 * * * *", async () => {
  if (!(await acquireCronLock("help-notify-sweep", LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await retryHelpRequestNotifications();
    if (result.notified.length || result.failed.length) {
      logger.info(`[help-notify-sweep] ${JSON.stringify(result)} in ${Date.now() - started}ms`);
    }
    await recordJobRun("help_notify_sweep", {
      status: "Success",
      startedAt,
      durationMs: Date.now() - started,
      details: result,
    });
  } catch (error) {
    await recordJobRun("help_notify_sweep", {
      status: "Failed",
      startedAt,
      durationMs: Date.now() - started,
      error: String(error),
    });
  }
});

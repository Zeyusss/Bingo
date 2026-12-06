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
import { unset } from "@packages/libs/mongo/unset";

const logger = createLogger("order-service");

export const AUTO_DECIDE_BATCH = 25;
const LOCK_MS = 5 * 60 * 1000;
const OPEN_STATUSES = ["open", "awaiting_seller"];

// How long a case waits before a run tries it again, by how many times it has
// already been tried. The tick is fifteen minutes, so the first retry is the next
// run and a case that keeps failing steps back to twice a day.
//
// There is no give-up count, deliberately: a case refused because its funds were
// never frozen becomes decidable once the freeze repair in this same sweep runs,
// and a permanent cap would strand it with no record and no way back. The attempt
// stamp is what keeps a failing case from holding the head of the page while it
// waits.
export const AUTO_DECIDE_BACKOFF_MS = [0, 15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];
export const autoDecideBackoffMs = (attempts: number) =>
  AUTO_DECIDE_BACKOFF_MS[
    Math.min(Math.max(Number.isFinite(attempts) ? attempts : 0, 0), AUTO_DECIDE_BACKOFF_MS.length - 1)
  ];

/**
 * The order a sweep reads its page in: never tried first, then oldest clock.
 *
 * A page with no ordering hands back the same cases every run, so one case that
 * refuses every time starves every case behind it - and the buyer waiting longest
 * is not the one at the head. Mongo sorts an absent field first, so a case that
 * has never been attempted leads the page, and one that just refused goes to the
 * back of it.
 */
export const autoDecideOrder = () => [
  { sweepAttemptedAt: "asc" as const },
  { adminRequestDueAt: "asc" as const },
];

/**
 * The refusals that are permanent for the ask this sweep makes.
 *
 * decideCase answers `order_refund_blocked` when the money on the order cannot be
 * refunded at all - under a bank dispute, already refunded, a hand settlement in
 * progress, or a payment that cannot be attributed to an order - and
 * `nothing_left` when there is no refundable amount left. The sweep only ever asks
 * for a full refund, so trying either again on the next run cannot change the
 * answer: the case needs a person to decide it as no refund or a replacement.
 *
 * Every other refusal is retried: a case can be busy, mid-transition, or waiting
 * on a freeze this same sweep repairs.
 */
export const AUTO_DECIDE_GIVE_UP = ["order_refund_blocked", "nothing_left"];

/**
 * The claim taken before a decision is attempted.
 *
 * It carries the attempt count the run read, so two runs cannot both count the
 * same attempt, and it is written before the decision rather than after it: a run
 * that dies mid-decision then moves the case to the back of the next page instead
 * of trying it first again. decideCase is idempotent as well, so a duplicate that
 * gets past this still cannot decide twice.
 */
export const sweepAttemptClaimWhere = (caseId: string, attempts: number) => ({
  id: caseId,
  ...(attempts === 0 ? { AND: [unset("sweepAttempts")] } : { sweepAttempts: attempts }),
});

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
  // written, which is every open case. Both arms are needed, through unset().
  // A case the sweep has given up on is not asked again: its refusal is permanent
  // for a full refund, and retrying it only spends a slot on every page.
  AND: [unset("decidedAt"), unset("sweepGaveUpAt")],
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
  // One entry per case or order a write could not touch. A failure here is not
  // the run's failure: it is the record of what the next run has to retry.
  failed: Array<{ id: string; step: string; error: string }>;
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
  const result: SweepResult = { runId, decided: [], refused: [], released: [], frozen: [], failed: [] };

  const due = await db.order_cases.findMany({
    where: autoDecideWhere(now),
    orderBy: autoDecideOrder(),
    take: AUTO_DECIDE_BATCH,
  });
  for (const orderCase of due) {
    const attempts = Number(orderCase.sweepAttempts ?? 0);
    // Still inside its own backoff: the page moves on to a case that is due
    // instead of spending the run on this one again.
    const lastAttempt = orderCase.sweepAttemptedAt
      ? new Date(orderCase.sweepAttemptedAt).getTime()
      : 0;
    if (lastAttempt && now.getTime() - lastAttempt < autoDecideBackoffMs(attempts)) continue;

    // The claim is what makes this safe without the lock: one run per case, and
    // the attempt counted before the decision, so a run that dies mid-decision
    // does not come back to the same case first next time.
    try {
      const claim = await db.order_cases.updateMany({
        where: sweepAttemptClaimWhere(orderCase.id, attempts),
        data: { sweepAttempts: attempts + 1, sweepAttemptedAt: now },
      });
      if (claim?.count !== 1) continue;
    } catch (claimError: any) {
      // A claim that cannot be written is not permission to decide: deciding
      // without it is exactly the every-run retry this closes.
      result.failed.push({
        id: orderCase.id,
        step: "claim",
        error: String(claimError?.message || claimError),
      });
      logger.error(
        `[case-sweep] run ${runId} could not claim ${orderCase.id}; the next run tries it: ${claimError}`,
      );
      continue;
    }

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
      // A refusal that cannot change on its own is recorded on the case, so the
      // page stops coming back to it and the next person to open it can see why
      // the sweep stopped asking.
      if (AUTO_DECIDE_GIVE_UP.includes(decision.reason)) {
        try {
          await db.order_cases.updateMany({
            where: { id: orderCase.id, AND: [unset("sweepGaveUpAt")] },
            data: { sweepGaveUpAt: now, sweepGaveUpReason: decision.reason },
          });
          logger.warning(
            `[case-sweep] run ${runId} gave up on ${orderCase.id}: ${decision.reason} cannot change by asking again; it needs a person to decide it as no refund or a replacement.`,
          );
        } catch (giveUpError: any) {
          result.failed.push({
            id: orderCase.id,
            step: "give-up",
            error: String(giveUpError?.message || giveUpError),
          });
        }
      }
    }
  }

  const stale = await db.orders.findMany({
    where: staleFreezeWhere(),
    orderBy: { updatedAt: "asc" },
    take: AUTO_DECIDE_BATCH,
  });
  for (const order of stale) {
    try {
      const orderCase = await db.order_cases.findUnique({ where: { id: order.openCaseId } });
      const caseIsOpen = orderCase && OPEN_STATUSES.includes(orderCase.status) && !orderCase.decidedAt;
      if (caseIsOpen) continue;
      await setFundsFrozen({ orderId: order.id, caseId: order.openCaseId, frozen: false, now });
      result.released.push(order.id);
    } catch (releaseError: any) {
      // One order that cannot be unfrozen must not stop the rest of the repair, and
      // it must not stop the freeze phase below either: the two directions repair
      // different faults, and a single bad order used to abandon both.
      result.failed.push({
        id: order.id,
        step: "release",
        error: String(releaseError?.message || releaseError),
      });
      logger.error(
        `[case-sweep] run ${runId} could not release the freeze on order ${order.id}; the next run retries: ${releaseError}`,
      );
    }
  }

  const missing = await db.order_cases.findMany({
    where: missingFreezeWhere(),
    orderBy: { openedAt: "asc" },
    take: AUTO_DECIDE_BATCH,
  });
  for (const orderCase of missing) {
    try {
      const order = await db.orders.findUnique({ where: { id: orderCase.orderId } });
      if (!order || order.fundsFrozenAt) continue;
      await setFundsFrozen({ orderId: order.id, caseId: orderCase.id, frozen: true, now });
      result.frozen.push(orderCase.id);
    } catch (freezeError: any) {
      result.failed.push({
        id: orderCase.id,
        step: "freeze",
        error: String(freezeError?.message || freezeError),
      });
      logger.error(
        `[case-sweep] run ${runId} could not freeze the funds for case ${orderCase.id}; the next run retries: ${freezeError}`,
      );
    }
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
    if (
      result.decided.length ||
      result.released.length ||
      result.frozen.length ||
      result.refused.length ||
      result.failed.length
    ) {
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

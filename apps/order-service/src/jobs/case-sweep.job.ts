// Two sweeps that keep the case record true without a person awake.
//
// 1. A seller's 48 hours running out escalates the case to a person. It does not
//    decide it. A machine cannot know whether the seller was told, and a seller
//    who was never notified cannot be silent - so the clock ends in a notification
//    to an admin, stamped on the case so it happens once, and a person decides.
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
import { setFundsFrozen } from "../utils/case-decision";
import { escalateCaseToAdmin, refusalFollowUp } from "../utils/case-escalation";
import { escalateReconciliation } from "../utils/reconciliation-queue";
import {
  emptyIncidentRun,
  incidentIndexReady,
  recordIncidentOutcome,
  reportUnreadableCase,
  type IncidentRun,
} from "../utils/case-unreadable-incidents";
import { jobRunStatusOf } from "./job-run-status";
import {
  HELP_NOTIFY_RETRY_AFTER_MS,
  claimableHelpRequestWhere,
  helpRequestLeaseUntil,
  unnotifiedHelpRequestWhere,
  notifySellerOfHelpRequest,
} from "../utils/help-request-notify";
import { unset } from "@packages/libs/mongo/unset";
import { caseOrderHeldMessage } from "../utils/case-order-filters";
import { readCasePage, type UnreadableCaseDocument } from "../utils/case-page-read";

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

// How long a decided case may wait for a hand payout before the sweep says it is overdue.
//
// One day, measured from `decidedAt` - the clock starts when a person decided the money
// goes back, not when the sweep first noticed. A payout made off-platform and never
// recorded leaves the case at `manual_pending` for ever: the settled marker never moves,
// no notice goes out, and nothing has a clock. The buyer is told when a payout IS
// recorded, so this is only about the never-recorded case, and the whole of the fix is
// this mark - no money column, no close, no notice.
export const HAND_PAYOUT_OVERDUE_AFTER_MS = 24 * 60 * 60 * 1000;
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
  //
  // The old sweep's give-up stamp is deliberately not here any more. It meant "a
  // full refund can never apply to these", which was the reasoning of the pass
  // that refunded; that pass hands the case to a person now, and a case it gave up
  // on is exactly the case a person has to see - still awaiting the seller, past
  // its clock, never handed to anyone. Nothing writes the stamp any more, so the
  // set is frozen at whatever the old sweep left, and those rows come back onto
  // this page.
  //
  // escalatedAt stays, and it means "handed over for the round the case is on
  // now": the writes that start a new round clear it (a new request to the seller,
  // a reopen, the seller's answer). So it keeps a case that already reached a
  // person for this clock off the page, and only for this clock - a case re-chased
  // or reopened and then run out of time is escalated again.
  AND: [unset("decidedAt"), unset("escalatedAt")],
});

/**
 * Cases a seller answered, which left awaiting_seller and therefore left the
 * page the due-seller pass reads.
 *
 * A case that reaches open on an answer still needs a person, and nothing else
 * tells one: without this pass the seller's answer replaces "refunded by a timer"
 * with "waiting for an admin who was never told". The marker is a positive range
 * test rather than `not: null`, which does not match an absent field on Mongo.
 *
 * sellerAnsweredAt names the round, and the answer clears the escalation stamp as
 * it writes it - an answer after the clock ran out is a new round, not the round
 * that already reached an admin - so unset("escalatedAt") here is exact too.
 */
export const answeredCaseWhere = (now: Date) => ({
  status: "open",
  sellerAnsweredAt: { gte: new Date(0) },
  AND: [unset("decidedAt"), unset("escalatedAt")],
});

/**
 * Decided cases whose hand payout nobody has recorded, a day after the decision.
 *
 * `status: "decided"` and not `in OPEN_STATUSES`: the mark means "a person still has to
 * record this payout", and a status whose exit does not exist must never carry it. No
 * writer of `closed` exists in the order service - grepped - so a closed case is not a
 * state this can strand today; if one is ever added, its writer answers this, not the
 * sweep.
 *
 * `decisionAmountMinor > 0` because a decision that refunds nothing owes no payout, and
 * `unset("handPayoutOverdueAt")` because the mark is what stops a second run - a plain
 * `null` matches nothing on Mongo when the column was never written, which is every row
 * this will ever stamp for the first time.
 *
 * The round the mark belongs to is the decision's, so both writes that start a new round
 * clear it: the decision (`case-decision.ts`, the same data object that sets `decidedAt`)
 * and a reopen (`cases.ts`, beside `decidedAt: null`). Without them a reopened case decided
 * again would carry the first decision's stamp, the queue would print "decided over a day
 * ago" about a decision made minutes earlier, and this page could never correct it - it
 * excludes a stamped row, so the new decision would lose its whole day of grace.
 *
 * `refundStatus` is matched exactly, and a padded value is out of scope rather than
 * unnoticed. A prefix match is expressible (`startsWith`, which this tree uses elsewhere) and
 * is not taken because it is not a trim: it would match values that only begin with
 * `manual_pending`, and it would stamp rows whose badge cannot show, because the refund
 * queue's read of the same column matches exactly too. Same value in both reads until then,
 * so the stamp and the sentence cannot disagree. The row that is actually broken (settleable
 * from the case screen because `settleManualRefund` trims, and unlisted here) is the queue's
 * read to fix, and that is its own row.
 */
export const handPayoutOverdueWhere = (now: Date) => ({
  status: "decided",
  refundStatus: "manual_pending",
  decisionAmountMinor: { gt: 0 },
  decidedAt: { lte: new Date(now.getTime() - HAND_PAYOUT_OVERDUE_AFTER_MS) },
  AND: [unset("handPayoutOverdueAt")],
  // A declaration answers the mark for one round and starts the next. The case is still
  // decided with no payout recorded, so leaving it unmarked for ever would give the row no
  // clock at all - which is the state this mark exists to end - and a person who declared
  // "nothing was recorded" once would never be asked again. A day after the declaration it
  // is stamped again, and the queue says so a second time.
  OR: [
    { handPayoutUnrecordedDeclaredAt: null },
    { handPayoutUnrecordedDeclaredAt: { isSet: false } },
    { handPayoutUnrecordedDeclaredAt: { lte: new Date(now.getTime() - HAND_PAYOUT_OVERDUE_AFTER_MS) } },
  ],
});

/**
 * The claim, pinned the way `escalationClaimWhere` pins: the case as the run read it.
 *
 * A case settled, reopened or re-decided between the page read and its turn is not the
 * case this run is stamping, and the mark would then describe a decision that has been
 * replaced. `decidedAt` is the clock itself, so a second decision moves it and this claim
 * misses.
 */
export const handPayoutOverdueClaimWhere = (orderCase: {
  id: string;
  status?: string | null;
  refundStatus?: string | null;
  decidedAt?: any;
  handPayoutUnrecordedDeclaredAt?: any;
}) => ({
  id: orderCase.id,
  ...(orderCase.status ? { status: orderCase.status } : {}),
  ...(orderCase.refundStatus ? { refundStatus: orderCase.refundStatus } : {}),
  ...(orderCase.decidedAt ? { decidedAt: orderCase.decidedAt } : {}),
  // A declaration between the page read and this write answers the round the row was read
  // in, so the stamp would land on a clock somebody has already answered. Pinned only when
  // the row carried one: a `null` pin matches nothing on Mongo for a column never written,
  // which is every row this stamps for the first time.
  ...(orderCase.handPayoutUnrecordedDeclaredAt
    ? { handPayoutUnrecordedDeclaredAt: orderCase.handPayoutUnrecordedDeclaredAt }
    : {}),
  AND: [unset("handPayoutOverdueAt")],
});

/** Orders still marked frozen whose case is no longer open. */
export const staleFreezeWhere = () => ({
  fundsFrozenAt: { not: null },
  openCaseId: { not: null },
});

/**
 * The freeze page, with the cases that can never take the mark left off it.
 *
 * Two open cases on one order are possible only where the one-open-per-order index is
 * missing - it is a hand-run deploy step, not a schema constraint - and while the first
 * case holds the order's mark the second can never take it.
 *
 * This has to be a where clause, not a check in the loop. A held case has never taken a
 * mark, so its own fundsFrozenAt is unset, so it is on this page - and it stays there
 * every run, because nothing about it changes while its holder is open. Left in, a full
 * page of held cases starves every case opened after them: those cases never have their
 * funds frozen and nothing says so. Twenty-five of them is the whole page.
 *
 * `notIn` on the marked orders rather than a join, because the mark lives on the order
 * and this collection cannot read it: one read of the marked orders, then this. An order
 * with a mark is never one this pass should freeze - the pair (fundsFrozenAt,
 * openCaseId) is written together in setFundsFrozen, so a mark without the case's own
 * stamp means another case holds it.
 */
export const freezePageWhere = (markedOrderIds: string[]) => ({
  ...missingFreezeWhere(),
  ...(markedOrderIds.length ? { orderId: { notIn: markedOrderIds } } : {}),
});

/** Orders whose case mark is set, which is what the freeze page excludes. */
export const markedOrderWhere = () => ({ openCaseId: { not: null } });

/** Open cases whose order carries no freeze. */
export const missingFreezeWhere = () => ({
  status: { in: OPEN_STATUSES },
  // Same reason as above, for both columns: an open case has usually never
  // written either field, and `null` alone would match none of them.
  AND: [
    { OR: [{ fundsFrozenAt: null }, { fundsFrozenAt: { isSet: false } }] },
    { OR: [{ decidedAt: null }, { decidedAt: { isSet: false } }] },
    // A case whose order can never carry a mark is stamped once and then left off this page:
    // retrying it every fifteen minutes forever wrote a log line nobody could act on and made
    // the run read as failing. The stamp is `freezeRefusedAt`, and the case stays undecided -
    // a person still decides it, which is why `autoDecideWhere` deliberately does not filter
    // on this field.
    unset("freezeRefusedAt"),
  ],
});

/**
 * The refusals that can never clear on their own, and the ones that can.
 *
 * `setFundsFrozen` takes the order with the same arms the open path uses, so a case can be open
 * on an order that will refuse the mark for as long as it exists. Two of the four answers are
 * permanent: `cancelled` is a terminal status, and `closed` means the claim could not read the
 * order. The other two are not, and treating them the same would stop a case that could still be
 * frozen: `refund-pending` can move to `refunded` or `manual`, and `held-by-another-case` is the
 * race the page excludes on its next run. So only the permanent two are stamped.
 *
 * `closed` is not enough on its own to stamp, though: `case-decision.ts` reaches it through a
 * `.catch(() => null)`, so a read that failed once looks exactly like an order that is gone. The
 * caller reads the order itself before stamping, and only a genuinely absent row is stamped
 * `order_missing`; a row that is there, or a read that cannot answer, keeps retrying.
 */
const PERMANENT_FREEZE_REFUSALS = new Set(["cancelled", "closed"]);

const permanentFreezeRefusal = (error: any): string | null => {
  if (!error || error.code !== "CASE_ORDER_HELD") return null;
  const reason = String(error.reason ?? "");
  return PERMANENT_FREEZE_REFUSALS.has(reason) ? reason : null;
};

/** The reason stamped for a claim the order refuses, after the absent-row check above. */
const freezeRefusalReasonCode = (refusal: string, orderIsGone: boolean): string =>
  orderIsGone ? "order_missing" : `order_${refusal}`;

export type SweepResult = {
  runId: string;
  /** Cases handed to an admin this run, because the seller's clock ran out. */
  escalated: string[];
  refused: Array<{ caseId: string; reason: string }>;
  released: string[];
  frozen: string[];
  /**
   * Cases stamped this run as never freezable: their order refuses the mark permanently, so no
   * later pass can freeze them and none can decide them either. Recorded on the case, once, and
   * printed here so a run says what it gave up on rather than failing on it every fifteen minutes.
   */
  stranded: string[];
  /** Cases stamped this run as decided, past their deadline, with no payout recorded. */
  overdue: string[];
  // One entry per case or order a write could not touch. A failure here is not
  // the run's failure: it is the record of what the next run has to retry.
  failed: Array<{ id: string; step: string; error: string }>;
  // One entry per case document the read could not convert, with the field that did not match
  // the schema. Kept apart from `failed` because it is not a write that did not land: the case
  // behind it was never looked at, and the page it sat on came back short of what was asked
  // for. A run that recorded only `failed` read as healthy while covering fewer orders than its
  // own page, which is the failure this field exists to make visible.
  unreadable: Array<{ step: string; id: string; field: string }>;
  // The alert path's own outcome, kept apart from `failed`: a document nobody could tell an admin
  // about is not a write that needs retrying, and the two must not be counted as one thing.
  incidentAlerts: IncidentRun;
};

/**
 * Record and log the documents a page could not convert.
 *
 * The id and the field are both named, because they answer different questions: the id is what a
 * person repairs, and the field is what tells them what is wrong with it. A line that said only
 * "a case could not be read" would send someone to the log to learn nothing.
 *
 * It goes to `unreadable` rather than `failed` and the run status reads both, so the difference
 * between "a write did not land" and "a case was never looked at" survives in the record while
 * neither of them can record a healthy run.
 */
const recordUnreadable = (
  result: SweepResult,
  step: "due" | "answered" | "overdue" | "freeze",
  documents: UnreadableCaseDocument[],
  runId: string,
) => {
  for (const document of documents) {
    result.unreadable.push({ step, id: document.id, field: document.field });
    logger.error(
      `[case-sweep] run ${runId} could not read case ${document.id} on the ${step} page: the stored "${document.field}" does not match the schema (${document.error}). The rest of the page was read and this case was not looked at.`,
    );
  }
};
/**
 * Tell an admin about each document the page could not read, once per unresolved case.
 *
 * Kept out of `failed` on purpose. `failed` is the list of steps this run has to retry; an incident
 * is a person's work, and folding the two together would make the run's own list mean two things
 * again. The index is asked for once per run: without it the once-only guarantee does not exist, so
 * nothing is written and the run says so instead of sending a notice it cannot promise is the only
 * one.
 */
const reportUnreadableDocuments = async (
  db: any,
  documents: Array<{ id: string; field: string }>,
  step: "due" | "answered" | "overdue" | "freeze",
  // The moment THIS page was read, not the run's start. A repair can land between two pages of one
  // run, and an observation dated to the run's start would date a later page's break before that
  // repair - hiding a real recurrence or closing a row it should not.
  input: { observedAt: Date; runId: string },
  state: { alerts: IncidentRun; index: { ready: boolean; reason?: string } | null },
) => {
  if (documents.length === 0) return;
  // Nothing new may replace the run's structured details with a generic failure: every call here is
  // caught, recorded in the alert field, and the sweep carries on with the rest of its work.
  try {
    if (state.index === null) state.index = await incidentIndexReady(db);
  } catch (error: any) {
    const reason = `the incident index could not be checked: ${error?.message ?? error}`;
    logger.error(`[case-sweep] run ${input.runId} cannot alert on ${documents.length} unreadable case(s): ${reason}`);
    for (const document of documents) {
      recordIncidentOutcome(state.alerts, { caseId: document.id, status: "failed", error: reason });
    }
    return;
  }
  if (!state.index.ready) {
    const reason = state.index.reason ?? "the incident collection is not ready";
    logger.error(
      `[case-sweep] run ${input.runId} cannot alert on ${documents.length} unreadable case(s): ${reason}. The run stays non-success and the documents are still named in its details.`,
    );
    for (const document of documents) {
      recordIncidentOutcome(state.alerts, { caseId: document.id, status: "failed", error: reason });
    }
    return;
  }
  for (const document of documents) {
    let outcome;
    try {
      outcome = await reportUnreadableCase({
        db,
        now: input.observedAt,
        runId: input.runId,
        observation: { caseId: document.id, field: document.field, step },
      });
    } catch (error: any) {
      outcome = { caseId: document.id, status: "failed" as const, error: String(error?.message ?? error) };
    }
    recordIncidentOutcome(state.alerts, outcome);
    if (outcome.status === "failed") {
      logger.error(
        `[case-sweep] run ${input.runId} could not open an incident for case ${document.id}: ${outcome.error}`,
      );
    }
  }
};


export const runCaseSweep = async (input: {
  prisma?: any;
  now?: Date;
  runId?: string;
  escalate?: (input: {
    db: any;
    orderCase: any;
    now: Date;
    runId: string;
    kind?: "seller_clock_expired" | "seller_answered";
  }) => Promise<{ ok: boolean; reason?: string }>;
} = {}): Promise<SweepResult> => {
  const db = input.prisma ?? prisma;
  const now = input.now ?? new Date();
  const runId = input.runId ?? randomUUID();
  const escalate = input.escalate ?? escalateCaseToAdmin;
  const result: SweepResult = {
    runId,
    escalated: [],
    refused: [],
    released: [],
    frozen: [],
    stranded: [],
    overdue: [],
    failed: [],
    unreadable: [],
    incidentAlerts: emptyIncidentRun(),
  };
  const incidentState = { alerts: result.incidentAlerts, index: null as { ready: boolean; reason?: string } | null };

  const dueReadAt = new Date();
  const duePage = await readCasePage(db, {
    where: autoDecideWhere(now),
    orderBy: autoDecideOrder(),
    take: AUTO_DECIDE_BATCH,
  });
  recordUnreadable(result, "due", duePage.unreadable, runId);
  await reportUnreadableDocuments(db, duePage.unreadable, "due", { observedAt: dueReadAt, runId }, incidentState);
  for (const orderCase of duePage.rows) {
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
    // repairs below matter even when a case cannot be escalated.
    //
    // What used to be here was an automatic full refund for a "silent" seller. It
    // fired on a timer, refunded in full, and told nobody but the buyer - while the
    // seller could not answer at all (the answer route and the seller's own list
    // both hid a request once its case opened). A clock that ends in money moving
    // has to end at a person.
    const escalation = await escalate({
      db,
      orderCase,
      now,
      runId,
    }).catch((error: any) => ({
      ok: false as const,
      reason: "escalation_threw",
      message: String(error?.message || error),
    }));
    if (escalation.ok) {
      result.escalated.push(orderCase.id);
    } else {
      result.refused.push({ caseId: orderCase.id, reason: escalation.reason ?? "escalation_failed" });
      logger.error(
        `[case-sweep] run ${runId} could not escalate ${orderCase.id}: ${escalation.reason}. ${refusalFollowUp(escalation.reason)}`,
      );
    }
  }

  // The second pass: cases a seller answered. Same escalation, different sentence.
  const answeredReadAt = new Date();
  const answeredPage = await readCasePage(db, {
    where: answeredCaseWhere(now),
    orderBy: { sellerAnsweredAt: "asc" },
    take: AUTO_DECIDE_BATCH,
  });
  recordUnreadable(result, "answered", answeredPage.unreadable, runId);
  await reportUnreadableDocuments(db, answeredPage.unreadable, "answered", { observedAt: answeredReadAt, runId }, incidentState);
  for (const orderCase of answeredPage.rows) {
    const escalation = await escalate({ db, orderCase, now, runId, kind: "seller_answered" }).catch(
      (error: any) => ({ ok: false as const, reason: "escalation_threw", message: String(error?.message || error) }),
    );
    if (escalation.ok) {
      result.escalated.push(orderCase.id);
    } else {
      result.refused.push({ caseId: orderCase.id, reason: escalation.reason ?? "escalation_failed" });
      logger.error(
        `[case-sweep] run ${runId} could not hand answered case ${orderCase.id} to an admin: ${escalation.reason}. ${refusalFollowUp(escalation.reason)}`,
      );
    }
  }

  // The fourth pass: a decision that owes a hand payout and nothing has recorded one.
  // It writes one column on the case and nothing on the order - no money column, no
  // status, no close - because the fact it records is "a person still has to do this",
  // and the money is already where the decision put it.
  const overdueReadAt = new Date();
  const overduePage = await readCasePage(db, {
    where: handPayoutOverdueWhere(now),
    orderBy: { decidedAt: "asc" },
    take: AUTO_DECIDE_BATCH,
  });
  recordUnreadable(result, "overdue", overduePage.unreadable, runId);
  await reportUnreadableDocuments(db, overduePage.unreadable, "overdue", { observedAt: overdueReadAt, runId }, incidentState);
  for (const orderCase of overduePage.rows) {
    try {
      const claim = await db.order_cases.updateMany({
        where: handPayoutOverdueClaimWhere(orderCase),
        data: { handPayoutOverdueAt: now },
      });
      // A claim that misses is a case that moved, or one this run is not the first to
      // stamp. Neither is a failure, so neither is recorded as one.
      if (claim?.count !== 1) continue;
      result.overdue.push(orderCase.id);
    } catch (claimError: any) {
      result.failed.push({
        id: orderCase.id,
        step: "overdue",
        error: String(claimError?.message || claimError),
      });
      logger.error(
        `[case-sweep] run ${runId} could not stamp case ${orderCase.id} as overdue; the next run retries: ${claimError}`,
      );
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
      // A false answer means the case is open again - a reopen landed between the
      // read above and this write - so the mark stays and nothing was released.
      const released = await setFundsFrozen({ orderId: order.id, caseId: order.openCaseId, frozen: false, now });
      if (released === false) continue;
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

  // One read of the marked orders and one read of the page's orders, not one read per
  // case: the page is a batch of twenty-five and a per-case read is the shape that looks
  // fine on a fixture and falls over on a full page.
  const markedOrders = await db.orders.findMany({ where: markedOrderWhere(), select: { id: true } });
  const markedOrderIds: string[] = (markedOrders ?? []).map((order: any) => String(order.id));
  const freezeReadAt = new Date();
  const missingPage = await readCasePage(db, {
    where: freezePageWhere(markedOrderIds),
    orderBy: { openedAt: "asc" },
    take: AUTO_DECIDE_BATCH,
  });
  recordUnreadable(result, "freeze", missingPage.unreadable, runId);
  await reportUnreadableDocuments(db, missingPage.unreadable, "freeze", { observedAt: freezeReadAt, runId }, incidentState);
  const missing = missingPage.rows;
  const pageOrders = new Map<string, any>();
  if (missing.length) {
    const rows = await db.orders.findMany({ where: { id: { in: missing.map((c: any) => c.orderId) } } });
    for (const row of rows ?? []) pageOrders.set(String(row.id), row);
  }
  // Stamp a case the sweep can never freeze, once. The guard is the field itself, so a second
  // pass - or a concurrent one - writes nothing and says nothing: the record is the stamp, and a
  // line per run is what this replaces.
  const recordStranded = async (caseId: string, reason: string, cause: unknown) => {
    const stamped = await Promise.resolve()
      .then(() =>
        db.order_cases.updateMany({
          where: { id: caseId, AND: [unset("freezeRefusedAt")] },
          data: { freezeRefusedAt: now, freezeRefusedReason: reason },
        }),
      )
      .catch(() => null);
    if (stamped?.count !== 1) return;
    result.stranded.push(caseId);
    logger.error(
      `[case-sweep] run ${runId} case ${caseId} cannot take its order's mark (${reason}); ` +
        `recorded on the case and no longer retried, and it still needs a person to decide it: ${cause}`,
    );
  };

  for (const orderCase of missing) {
    try {
      const order = pageOrders.get(String(orderCase.orderId));
      if (!order) {
        // No order row at all. This used to be a silent `continue`: the case stayed on the page
        // and nothing anywhere said its order was missing, which is the one state the queue's
        // "the order record is gone" sentence is written for. Stamped once, like a refusal.
        await recordStranded(orderCase.id, "order_missing", new Error(`order ${orderCase.orderId} is not there`));
        continue;
      }
      // The steady state - a case another open case holds - is off the page by the where
      // above, so reaching this with a foreign mark means the mark landed between that
      // read and this loop. That is the race the held refusal was written for, and it is
      // recorded rather than skipped: the next run's page leaves the case out, so the
      // line is a record of the race, not a steady state that repeats forever.
      if (order.openCaseId && order.openCaseId !== orderCase.id) {
        const held = caseOrderHeldMessage(String(order.id), orderCase.id, "held-by-another-case");
        result.failed.push({ id: orderCase.id, step: "freeze", error: held });
        logger.warning(`[case-sweep] run ${runId} ${held}`);
        continue;
      }
      if (order.fundsFrozenAt) continue;
      // A false answer means the case was decided or released after the read above,
      // so nothing was frozen and its fundsReleasedAt was left alone.
      const frozen = await setFundsFrozen({
        orderId: order.id,
        caseId: orderCase.id,
        frozen: true,
        now,
        onlyWhileOpen: true,
      });
      if (frozen === false) continue;
      result.frozen.push(orderCase.id);
    } catch (freezeError: any) {
      const refusal = permanentFreezeRefusal(freezeError);
      if (refusal) {
        // `closed` covers two different facts: an order row that is gone, and a read that failed
        // once and was swallowed by case-decision's own `.catch(() => null)`. Only the first is
        // permanent, so the order is read here before anything is stamped - a transient failure
        // that got a permanent mark would strand a case that the next pass could have frozen.
        let orderIsGone = false;
        if (refusal === "closed") {
          orderIsGone = await Promise.resolve()
            .then(() => db.orders.findUnique({ where: { id: orderCase.orderId }, select: { id: true } }))
            .then((row: any) => row === null)
            .catch(() => false);
          if (!orderIsGone) {
            // The row is there, or the read cannot answer: this is the retry path, not a stamp.
            result.failed.push({
              id: orderCase.id,
              step: "freeze",
              error: String(freezeError?.message || freezeError),
            });
            logger.error(
              `[case-sweep] run ${runId} could not freeze the funds for case ${orderCase.id}; the next run retries: ${freezeError}`,
            );
            continue;
          }
        }
        await recordStranded(orderCase.id, freezeRefusalReasonCode(refusal, orderIsGone), freezeError);
        continue;
      }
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
// max-gap: 15m
export const caseSweepJob = scheduleJob("case-sweep", "*/15 * * * *", async () => {
  if (!(await acquireCronLock("case-sweep", LOCK_MS))) return;
  const startedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const result = await runCaseSweep();
    if (
      result.escalated.length ||
      result.released.length ||
      result.frozen.length ||
      result.overdue.length ||
      result.refused.length ||
      result.stranded.length ||
      result.failed.length ||
      result.unreadable.length
    ) {
      logger.info(`[case-sweep] ${JSON.stringify(result)} in ${Date.now() - started}ms`);
    }
    // The status answers "did the run do its work", and the run already knows: a case
    // whose step threw is in `failed`, and recording Success for it was a claim the run
    // itself contradicted. The rule is the one job-run-status.ts holds, not a second
    // answer to the same word.
    //
    // An unreadable document counts through that same rule rather than beside it. The case on it
    // was never looked at, so the run covered fewer orders than the page it asked for, and a green
    // run over a page nobody could read is exactly the silence this row was opened about.
    // reconciliation_sweep below keeps Success for its own unreadable records deliberately: there
    // the record was escalated, so the run did its work. That difference is the reason this one is
    // counted rather than the word being reused, and it is held by a case on each side.
    await recordJobRun("case_sweep", {
      status: jobRunStatusOf({ failed: result.failed.length + result.unreadable.length }),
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
// max-gap: 1h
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

// max-gap: 10m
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

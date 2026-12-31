// Money that landed with nothing attached to it, kept where a job can find it.
//
// The webhook answers Stripe 200 on these branches, and its only record of them
// used to be the `stripe-event:<id>` key with a 24h TTL: a double charge was one
// admin notice that scrolled away and a key that expired unread. Nothing asked
// Stripe again, so whether the buyer's money ever came back was knowable only by
// a person opening the dashboard.
//
// A record here is one payment that needs a person, keyed by the Stripe event.
// The sweep re-reads each one at Stripe: a payment whose money is back, or one
// that was never taken, is dropped; one that still holds money - or one that
// cannot be read at all - is escalated, and again a day later, until it is
// settled. Silence is the one outcome this queue must not have.
import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { adminRecipient } from "@packages/libs/notify/admins";

const logger = createLogger("order-service");

// The Stripe client is read when a run needs it, not when this module loads: the
// shared module builds one at import time, which makes it unusable from anything
// that is imported without a key (a job file, a unit test).
const stripeClient = (): any => require("../controllers/order/shared").stripe;

export const RECONCILIATION_QUEUE_KEY = "stripe-reconciliation:pending";

// An hour is long enough for an admin to have seen the first notice and acted on
// it, and short enough that a double charge is not a day old before anyone is
// told twice.
export const ESCALATE_AFTER_MS = 60 * 60 * 1000;
// After the first escalation, once a day. Money that is still held is still the
// answer to "did anyone deal with this", so the reminder does not stop on its own.
export const ESCALATE_EVERY_MS = 24 * 60 * 60 * 1000;

const READ_TIMEOUT_MS = 5_000;
// Stripe pages refunds in tens. Five pages is five hundred refunds on one charge,
// far past anything this marketplace produces; the cap is there so a bad answer
// cannot spin, and a list that hits it is not trusted.
const REFUND_PAGE_SIZE = 100;
const REFUND_MAX_PAGES = 5;

/**
 * How long a pass may keep taking records, measured from the moment it starts.
 *
 * Below the sweep's five-minute cron lock (LOCK_MS in case-sweep.job.ts) on purpose: a pass
 * that outlives its lock is a pass the next hourly run starts on top of, over the same
 * records, so an unresponsive provider multiplies reads against itself instead of queueing
 * behind them. A record against a provider that never answers costs the intent read plus the
 * charge read plus up to five refund pages, each with a five-second timeout, so a handful of
 * them is the whole budget.
 *
 * Stopping is only safe because the walk is a rotation: a deadline over a fixed order would
 * starve everything past the cut for ever.
 */
export const PASS_DEADLINE_MS = 4 * 60 * 1000;

export type ReconciliationRecord = {
  eventId: string;
  intentId: string | null;
  sessionId: string | null;
  /**
   * The arm that queued the payment. A stable label: a reader groups by it and a spec
   * asserts on it, so it never carries the particular refusal - that is `reason`.
   */
  kind: string;
  /**
   * Why that arm refused, in its own vocabulary (`conflict`, `amount_above_total`,
   * `case_gone`). Present only where the refusal has one; a queue entry that exists
   * for another reason (a throw) has none, and the notice then says the kind alone.
   *
   * The exception is a claim the webhook could not release: it rides on the record of the
   * arm whose work it lost (`claim-release-failed`), because that record is the only thing
   * left that asks about the payment - the retry Stripe sends is answered as a duplicate.
   */
  reason?: string;
  amountMinor: number | null;
  orderIds: string[];
  createdAt: string;
  lastEscalatedAt?: string;
  /**
   * When this pass last asked the provider about the payment. The pass walks the queue in
   * ascending order of this stamp, so a run that stops at its deadline resumes at the record
   * after the one it stopped on rather than starting the same head again.
   */
  lastAskedAt?: string;
};

/**
 * Adds a payment to the queue. Keyed by the event, so a redelivery of the same
 * event overwrites its own record rather than queueing the payment twice.
 *
 * When the record already exists its clock is kept: a redelivery must not reset
 * `createdAt` (which would keep the payment from ever reaching an hour old) or
 * `lastEscalatedAt` (which would let it escalate twice inside a day).
 */
export const recordReconciliation = async (
  input: {
    eventId: string;
    intentId?: string | null;
    sessionId?: string | null;
    kind: string;
    reason?: string;
    amountMinor?: number | null;
    orderIds?: string[];
    now?: Date;
    redis?: any;
  },
): Promise<ReconciliationRecord> => {
  const cache = input.redis ?? redis;
  let existing: ReconciliationRecord | null = null;
  // Two failures on this read, and only one of them means "no record".
  //
  // A record that will not parse is replaced by this one: the fields below are the whole record, and
  // losing the clock of a corrupt entry loses nothing.
  //
  // A fault on the READ is not that. The empty catch this replaces turned a Redis outage into "no
  // record", so the write below replaced a record whose clock it could not see - resetting
  // `createdAt`, which keeps the payment from ever reaching an hour old, and `lastEscalatedAt`, which
  // lets it escalate twice in a day. The queue is the only pointer a person has to an unsettled
  // payment, so a fault here may not become an absence: it propagates, and the caller's retry does
  // the work with the record it can then read. A caller with no retry behind it (a sweep that will
  // come round again) should catch this, skip the item and name the payment in its own log rather
  // than treating the failure as a record it may overwrite.
  let raw: string | null = null;
  try {
    raw = await cache.hget(RECONCILIATION_QUEUE_KEY, input.eventId);
  } catch (error: any) {
    throw new Error(
      `the reconciliation record for event ${input.eventId} could not be read (${error?.message ?? error}), ` +
        `so this write would replace a record it cannot see - refusing to lose its clock`,
      { cause: error },
    );
  }
  if (raw) {
    try {
      existing = JSON.parse(String(raw));
    } catch {
      // A record that will not parse is replaced by this one: the fields below are
      // the whole record, and losing the clock of a corrupt entry loses nothing.
    }
  }
  const record: ReconciliationRecord = {
    eventId: input.eventId,
    intentId: input.intentId ?? existing?.intentId ?? null,
    sessionId: input.sessionId ?? existing?.sessionId ?? null,
    kind: input.kind,
    ...(input.reason ?? existing?.reason ? { reason: input.reason ?? existing?.reason } : {}),
    amountMinor: input.amountMinor ?? existing?.amountMinor ?? null,
    orderIds: input.orderIds ?? existing?.orderIds ?? [],
    createdAt: existing?.createdAt ?? (input.now ?? new Date()).toISOString(),
    ...(existing?.lastEscalatedAt ? { lastEscalatedAt: existing.lastEscalatedAt } : {}),
  };
  await cache.hset(RECONCILIATION_QUEUE_KEY, record.eventId, JSON.stringify(record));
  return record;
};

/** Every payment still waiting for a person. A record that will not parse is skipped, not trusted. */
export const listReconciliation = async (cache: any = redis): Promise<ReconciliationRecord[]> => {
  const stored = await cache.hgetall(RECONCILIATION_QUEUE_KEY);
  const records: ReconciliationRecord[] = [];
  for (const raw of Object.values(stored ?? {})) {
    try {
      const parsed = JSON.parse(String(raw));
      if (parsed && typeof parsed.eventId === "string") records.push(parsed);
    } catch {
      // Nothing to do with a corrupt field but leave it: dropping it would lose
      // the only pointer to a payment nobody has settled.
    }
  }
  return records;
};

export const settleReconciliation = async (eventId: string, cache: any = redis): Promise<void> => {
  await cache.hdel(RECONCILIATION_QUEUE_KEY, eventId);
};

export type MoneyState = "refunded" | "not_taken" | "held" | "unknown";

/**
 * What Stripe says about the money, from a charge and its refunds.
 *
 * The charge's own totals cannot answer this. Stripe counts a refund in
 * `amount_refunded` and sets `charge.refunded` as soon as the refund is created,
 * and a refund can be created `pending` or `requires_action` - the same two
 * states processRefund.ts refuses to call settled. Read off the totals, a refund
 * that is still in flight looks like money already returned, the record is
 * dropped, and if that refund later fails the money is held with nobody
 * watching it.
 *
 * The refund objects can answer it: the money is back only when every refund on
 * the charge is `succeeded` and together they cover what was captured. Anything
 * pending, requires_action, failed or canceled still holds money.
 */
/**
 * Whether a refund is still holding money.
 *
 * The statuses and what each means for the money, in one place:
 *   succeeded         the money moved, and it is not holding anything.
 *   pending           the provider accepted the refund and has not paid it out; it
 *                     can still fail, so the money is not back.
 *   requires_action   waiting on the buyer's bank; outstanding, not failed.
 *   failed, canceled  the money did not move and will not move by itself.
 *   anything else     a status this code does not know, which is not treated as
 *                     settled either: an unknown answer is not "the money is back".
 *
 * The queue decides what to escalate from this. The charge.refunded webhook asks
 * `refundSettlementOf` below instead, because "not in flight" is not the same answer
 * as "the money moved": a failed refund is settled and never arrived, and reading it
 * as settled is how money the buyer never received came to be treated as returned.
 * The status table is written once here and both readers read it, so a status neither
 * of them had seen when it was written cannot be answered two different ways.
 */
export const refundIsUnsettled = (refund: any): boolean => {
  const status = refund?.status;
  return status !== "succeeded" && status !== "failed" && status !== "canceled";
};

/** Where a refund's money is: moved, on its way, or never moving. */
export type RefundSettlement = "moved" | "in_flight" | "not_moved";

/**
 * The status table above, split where the money question needs it.
 *
 * `refundIsUnsettled` answers "is this still holding money", and for that a failed
 * refund and a succeeded one are the same answer. The promotion gate needs the
 * different question - did this refund put money back - and for that they are
 * opposite answers. A status neither reader has seen falls into "in_flight": the
 * answer that keeps money counted as outstanding rather than the one that marks it
 * returned.
 */
export const refundSettlementOf = (refund: any): RefundSettlement => {
  const status = refund?.status;
  if (status === "succeeded") return "moved";
  if (status === "failed" || status === "canceled") return "not_moved";
  return "in_flight";
};

export const moneyStateOfCharge = (charge: any, refunds: any[]): MoneyState => {
  if (!charge) return "unknown";
  // A charge that captured nothing is money that never left, whatever the intent
  // says: an auth-only charge left behind by a checkout that was abandoned.
  const capturedNothing =
    charge.captured === false ||
    (charge.amount_captured !== undefined && Number(charge.amount_captured) === 0);
  if (capturedNothing) return "not_taken";
  const capturedMinor = Number(charge.amount_captured ?? charge.amount ?? 0);
  if (!(capturedMinor > 0)) return "unknown";
  // A refund that has not settled yet blocks: pending and requires_action are
  // money on its way back, and a status this code does not know is not treated as
  // settled either. A failed or canceled refund does not block and does not count
  // towards the total - Stripe keeps those in the list for ever, so blocking on
  // them would leave a charge whose later refund succeeded escalating daily and
  // never settling.
  const hasUnsettled = refunds.some(refundIsUnsettled);
  if (hasUnsettled) return "held";
  const returnedMinor = refunds
    .filter((refund) => refund?.status === "succeeded")
    .reduce((sum, refund) => sum + Number(refund?.amount ?? 0), 0);
  return returnedMinor >= capturedMinor ? "refunded" : "held";
};

/** How much of a charge is still in the platform's hands: captured less what succeeded. */
const remainingMinorOf = (charge: any, refunds: any[]): number => {
  const capturedMinor = Number(charge?.amount_captured ?? charge?.amount ?? 0);
  const returnedMinor = refunds
    .filter((refund) => refund?.status === "succeeded")
    .reduce((sum, refund) => sum + Number(refund?.amount ?? 0), 0);
  return Math.max(0, capturedMinor - returnedMinor);
};

/** Every refund on the charge, read page by page. Throws if the list cannot be read. */
const readAllRefunds = async (api: any, charge: any): Promise<any[]> => {
  const inline = charge?.refunds?.data;
  const collected: any[] = Array.isArray(inline) ? [...inline] : [];
  let hasMore = Boolean(charge?.refunds?.has_more);
  for (let page = 0; hasMore && page < REFUND_MAX_PAGES; page += 1) {
    const last = collected[collected.length - 1]?.id;
    if (!last) throw new Error(`charge ${charge?.id} reported more refunds with no id to page from`);
    const next = await api.refunds.list(
      { charge: charge.id, limit: REFUND_PAGE_SIZE, starting_after: last },
      { timeout: READ_TIMEOUT_MS, maxNetworkRetries: 0 },
    );
    const data = Array.isArray(next?.data) ? next.data : [];
    collected.push(...data);
    hasMore = Boolean(next?.has_more);
  }
  if (hasMore) throw new Error(`charge ${charge?.id} has more refunds than ${REFUND_MAX_PAGES} pages`);
  return collected;
};

export type MoneyReading = {
  state: MoneyState;
  /** What is still held, in minor units, when the state is "held". */
  remainingMinor: number | null;
  /** What the charge actually captured, in minor units - not the intent's amount. */
  capturedMinor: number | null;
};

/**
 * What Stripe says about the money now, for a payment intent.
 *
 * A payment intent carries no refund list of its own, so the charge behind it is
 * expanded; when Stripe answers with the charge id instead of the object, the
 * charge is read by id rather than the payment being called unreadable.
 */
export const readMoneyState = async (api: any, intent: any): Promise<MoneyReading> => {
  if (!intent) return { state: "unknown", remainingMinor: null, capturedMinor: null };
  let charge = intent.latest_charge;
  if (typeof charge === "string") {
    charge = await api.charges.retrieve(charge, { expand: ["refunds"] }, { timeout: READ_TIMEOUT_MS, maxNetworkRetries: 0 });
  }
  if (!charge || typeof charge !== "object") {
    // No charge at all: a canceled intent never took the money.
    return {
      state: intent.status === "canceled" ? "not_taken" : "unknown",
      remainingMinor: null,
      capturedMinor: null,
    };
  }
  const refunds = await readAllRefunds(api, charge);
  const state = moneyStateOfCharge(charge, refunds);
  return {
    state,
    remainingMinor: state === "held" ? remainingMinorOf(charge, refunds) : null,
    capturedMinor: Number(charge.amount_captured ?? charge.amount ?? 0) || null,
  };
};

export type EscalationResult = {
  checked: number;
  settled: string[];
  escalated: string[];
  waiting: number;
  unreadable: number;
};

/**
 * Re-reads every queued payment at Stripe and tells an admin about the ones that
 * still hold money, or that cannot be read at all.
 *
 * A read that fails is not a resolution: the record is never settled on an
 * unreadable answer, because that would drop a payment from the queue on the
 * strength of a network error. But it is not silence either - past the same hour
 * the held payments wait, an unreadable one escalates and says that Stripe could
 * not be read, so a deleted intent or a revoked key is a person's problem on the
 * same clock rather than a record nobody ever hears about again.
 */
/**
 * The settled markers on a payment's orders against the money the provider says moved.
 *
 * `refundSettledMinor` only ever goes up: `settledMarkerFor` is the only thing that writes
 * it, it sets the marker when the row has none and otherwise increments it, and there is no
 * decrement anywhere. So a refund that settled and was later reversed - which no event in
 * this service reports, because the only refund event handled is charge.refunded - leaves
 * rows claiming money moved that the provider no longer shows.
 *
 * Two readers compare the record's settled money against a provider figure, and they ask
 * opposite questions. The charge.refunded hold asks whether the record covers the charge
 * (`recordIsSettled` in orders.ts, `settledTotal >= coveredMinor`), so it fires when the
 * record is behind - and a record ahead of the charge satisfies it, which is why a reversal
 * passes through it unseen. This sweep asks whether the record is ahead, which is the shape
 * a reversal leaves and the one nothing else looks at. settlePendingRefund holds two of
 * the order's own figures, the settled marker and the order's committed total, and writes
 * them together when it hands the order to a person. What it asks the provider is a state
 * (is a refund live, has it paid out), never a figure to compare. No other reader sees a
 * provider refund figure at all.
 *
 * Compared as a total, not per row: two orders each carrying 100.00 against a payment that
 * returned 150.00 are individually under the figure and together over it.
 */
export const settledAheadOfProvider = (
  rows: { id: string; refundSettledMinor?: number | null }[],
  movedMinor: number,
): { settledMinor: number; rows: { id: string; settledMinor: number }[] } | null => {
  const detail = rows.map((row) => ({
    id: String(row.id),
    settledMinor: Math.max(0, Math.round(Number(row.refundSettledMinor ?? 0))),
  }));
  const settledMinor = detail.reduce((sum, row) => sum + row.settledMinor, 0);
  const moved = Math.max(0, Math.round(Number(movedMinor ?? 0)));
  if (settledMinor <= moved) return null;
  return { settledMinor, rows: detail.filter((row) => row.settledMinor > 0) };
};

export const escalateReconciliation = async (
  input: {
    now?: Date;
    redis?: any;
    prisma?: any;
    stripe?: any;
    logger?: any;
    /** How long this pass may keep taking records. Defaults to PASS_DEADLINE_MS. */
    deadlineMs?: number;
    /** The clock the deadline is measured against, so a case can drive it. */
    clock?: () => number;
  } = {},
): Promise<EscalationResult> => {
  const cache = input.redis ?? redis;
  const db = input.prisma ?? prisma;
  const api = input.stripe ?? stripeClient();
  const log = input.logger ?? logger;
  const now = input.now ?? new Date();
  const clock = input.clock ?? Date.now;
  const deadline = clock() + (input.deadlineMs ?? PASS_DEADLINE_MS);
  const result: EscalationResult = { checked: 0, settled: [], escalated: [], waiting: 0, unreadable: 0 };

  // The rotation, and the reason a deadline is safe at all. Oldest ask first: a record the last
  // pass stopped before is at the head of the next one, and a record this pass asks moves to the
  // back by its own stamp. Ties fall back to the record's own clock and then its id, so two
  // records created in the same millisecond still have one order rather than the hash's.
  const records = [...(await listReconciliation(cache))].sort((a, b) => {
    const asked = (a.lastAskedAt ? new Date(a.lastAskedAt).getTime() : 0) -
      (b.lastAskedAt ? new Date(b.lastAskedAt).getTime() : 0);
    if (asked !== 0) return asked;
    const created = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    if (created !== 0) return created;
    return String(a.eventId).localeCompare(String(b.eventId));
  });
  // Records this pass did not take because it ran out of time. They stay queued, and the next
  // pass starts at the first of them.
  let deferred = 0;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (clock() >= deadline) {
      // Stop taking new records, not mid-record: the record being read keeps its answer, and
      // everything after it is the next pass's to start from.
      deferred = records.length - index;
      break;
    }
    result.checked += 1;

    let state: MoneyState = "unknown";
    let remainingMinor: number | null = null;
    let capturedMinor: number | null = null;
    // Why the sweep could not decide, so the escalation can say it instead of
    // leaving the record looking like a failed read for ever.
    let problem: string | null = null;

    if (!record.intentId) {
      problem = "the record carries no payment intent, so there is nothing to look up";
    } else {
      try {
        const intent = await api.paymentIntents.retrieve(
          record.intentId,
          { expand: ["latest_charge", "latest_charge.refunds"] },
          { timeout: READ_TIMEOUT_MS, maxNetworkRetries: 0 },
        );
        const reading = await readMoneyState(api, intent);
        state = reading.state;
        remainingMinor = reading.remainingMinor;
        capturedMinor = reading.capturedMinor;
        if (state === "unknown") problem = `Stripe answered for ${record.intentId} but not in a shape this sweep can decide on`;
      } catch (error) {
        problem = `Stripe could not be read: ${(error as Error)?.message}`;
        log.error(
          `[reconciliation] Could not read payment ${record.intentId} (event ${record.eventId}): ${(error as Error)?.message}. It stays queued.`,
        );
      }
    }

    if (state === "refunded" || state === "not_taken") {
      await settleReconciliation(record.eventId, cache);
      result.settled.push(record.eventId);
      log.info(
        `[reconciliation] Payment ${record.intentId} (event ${record.eventId}) is ${state === "refunded" ? "back with the buyer" : "no longer holding money"}; it leaves the queue.`,
      );
      continue;
    }

    // The record is staying, so this pass has asked about it: stamp the rotation now, before the
    // rest of the work, so a pass that dies mid-record still moves the next one past it instead of
    // starting the same head again. Written on the record this loop already holds, so the daily
    // escalation stamp below lands in the same field set rather than replacing it.
    record.lastAskedAt = now.toISOString();
    await cache.hset(RECONCILIATION_QUEUE_KEY, record.eventId, JSON.stringify(record));

    if (state === "unknown") result.unreadable += 1;

    const ageMs = now.getTime() - new Date(record.createdAt).getTime();
    const lastEscalatedMs = record.lastEscalatedAt ? new Date(record.lastEscalatedAt).getTime() : null;
    const due =
      ageMs >= ESCALATE_AFTER_MS &&
      (lastEscalatedMs === null || now.getTime() - lastEscalatedMs >= ESCALATE_EVERY_MS);
    if (!due) {
      result.waiting += 1;
      continue;
    }

    const hours = Math.max(1, Math.round(ageMs / (60 * 60 * 1000)));
    // What was taken, for the "of the X taken" clause: the charge's own captured
    // figure, because the record's amount is the intent's amount_received and
    // overstates a partial capture. The record is only the fallback, for a payment
    // Stripe could not be read for at all.
    const takenMinor =
      capturedMinor && capturedMinor > 0
        ? capturedMinor
        : record.amountMinor && record.amountMinor > 0
          ? record.amountMinor
          : null;
    // The amount a person has to act on is what is still held, not what was
    // charged: on a partly refunded charge the original figure would send an
    // admin looking for money that is already back.
    const heldMinor = remainingMinor != null && remainingMinor > 0 ? remainingMinor : takenMinor;
    const heldText = heldMinor ? `${(heldMinor / 100).toFixed(2)} EGP` : "an unrecorded amount";
    const originallyText =
      takenMinor && heldMinor && takenMinor !== heldMinor
        ? ` of the ${(takenMinor / 100).toFixed(2)} EGP taken`
        : "";
    const situation =
      state === "held"
        ? `still holds ${heldText}${originallyText}`
        : `could not be checked at all (${problem ?? "no reason recorded"})`;
    // A marker ahead of the money the provider shows is the one shape the webhook cannot
    // see: nothing in it lowers a marker, so a refund that settled and was later reversed
    // is invisible until something compares the two figures. This sweep has both, and only
    // in this branch: a payment the provider says is refunded or not taken has already left
    // the queue above, so the legitimate hand-payout shape - a marker above the charge with
    // the charge fully accounted for - never reaches here.
    let markerAheadSentence = "";
    if (state === "held" && capturedMinor != null && remainingMinor != null && record.orderIds?.length) {
      const movedMinor = Math.max(0, capturedMinor - remainingMinor);
      try {
        const rows = await db.orders.findMany({
          where: { id: { in: record.orderIds } },
          select: { id: true, refundSettledMinor: true },
        });
        const ahead = settledAheadOfProvider(rows, movedMinor);
        if (ahead) {
          const orderFigures = ahead.rows
            .map((row) => `${row.id}=${(row.settledMinor / 100).toFixed(2)}`)
            .join(", ");
          markerAheadSentence =
            ` The settled record on ${orderFigures} adds up to ${(ahead.settledMinor / 100).toFixed(2)} EGP, but Stripe shows ${(movedMinor / 100).toFixed(2)} EGP refunded on this payment.` +
            ` A refund that settled and was later reversed leaves exactly this, and so does a hand payout a person recorded outside the provider's refunds.` +
            ` Check the refunds at the provider and the case history on these orders before re-issuing anything, and do not record the difference as returned.`;
        }
      } catch (error) {
        // The notice is worth more than the sentence: an unreadable order table must not
        // stop the escalation it was going to add a line to.
        log.warning(
          `[reconciliation] could not read the settled markers for payment ${record.intentId}: ${(error as Error)?.message}`,
        );
      }
    }

    const title = "Money is still held on a payment that needs reconciliation";
    // The one reason in this queue where the held money may be a completed sale rather than money
    // that should go back. Which figure is larger decides what a person is looking at, and the
    // standing instruction below is wrong in both directions here: refunding the excess pays back a
    // sale the shop completed and leaves the buyer the goods, and refunding less than was captured
    // leaves the shop owed. So this reason gets its own sentence and no instruction to refund.
    //
    // The orders' total is re-read rather than carried on the record: an order's total is written at
    // checkout and does not move afterwards, so this is the same figure the capture was compared
    // against, and the record keeps the shape every other arm writes.
    let capturedMismatchSentence = "";
    let capturedMismatchInstruction: string | null = null;
    if (record.reason === "captured_amount_mismatch" && record.amountMinor && record.orderIds?.length) {
      try {
        const rows = await db.orders.findMany({
          where: { id: { in: record.orderIds } },
          select: { total: true },
        });
        if (rows.length > 0) {
          const ordersMinor = Math.round(
            rows.reduce((sum: number, row: any) => sum + Number(row.total ?? 0), 0) * 100,
          );
          const capturedText = `${(record.amountMinor / 100).toFixed(2)} EGP`;
          const ordersText = `${(ordersMinor / 100).toFixed(2)} EGP`;
          capturedMismatchSentence =
            ordersMinor > record.amountMinor
              ? `The orders on this session total ${ordersText}, more than the ${capturedText} the provider captured, so the shop was paid less than its orders record.`
              : `The provider captured ${capturedText}, more than the ${ordersText} the orders on this session total, so the excess has no order behind it.`;
        }
      } catch (error) {
        // The notice is worth more than the sentence: an unreadable order table must not stop the
        // escalation it was going to add a line to.
        log.warning(
          `[reconciliation] could not read the order totals for payment ${record.intentId}: ${(error as Error)?.message}`,
        );
      }
      capturedMismatchInstruction =
        "Check the captured figure against the orders before moving any money: the money here may be a sale that completed.";
    }
    // Row 1905. This kind is queued when a reinstatement cleared the orders and the refund
    // obligation behind them could not be re-opened, so the buyer's money has nothing left to
    // send it back. The standing instruction - check the payment in Stripe and refund it - sends
    // a person to refund at the provider, which is the one action that makes the record wrong:
    // the obligation stays closed and nothing downstream knows the buyer was paid. The repair
    // itself is only reachable from the webhook that queued this, so the notice says that rather
    // than pointing at an action no screen can take.
    const reopenMissedInstruction =
      record.kind === "refund-obligation-reopen-missed"
        ? "The refund obligation on these orders is still closed, so nothing will send the buyer their money back. " +
          "No screen re-opens it yet, so this one needs engineering rather than a payment action. " +
          "Refunding at the provider instead erases the record of what the buyer is owed."
        : null;
    const message =
      `Payment ${record.intentId ?? "unknown"} ${situation} after ${hours}h. ` +
      `Why it is queued: ${record.kind}${record.reason ? ` (${record.reason})` : ""}. ` +
      `Checkout session ${record.sessionId ?? "unknown"}, order(s) ${record.orderIds.join(", ") || "none"}. ` +
      (capturedMismatchSentence ? `${capturedMismatchSentence} ` : "") +
      `${capturedMismatchInstruction ?? reopenMissedInstruction ?? "Check the payment in Stripe and refund it, or record why it stands."} ` +
      `This notice repeats daily until the payment is settled.` +
      markerAheadSentence;

    try {
      // One row, resolved through the shared resolver (#531): the admin list
      // unions the rows addressed to the admins that exist, so a row per admin
      // would show the same notice several times. The webhook's immediate notice
      // on the same payment goes to the same single recipient for the same
      // reason; the difference is that this one repeats until it is settled.
      const recipient = await adminRecipient(log);
      if (!recipient) {
        // No admin account: adminRecipient has logged it. The record keeps its
        // old timestamp so the next run tries again rather than waiting a day.
        continue;
      }
      await db.notifications.create({
        data: {
          title,
          message,
          creatorId: recipient.id,
          receiverId: recipient.id,
          redirect_link: "/dashboard/orders",
        },
      });
    } catch (error) {
      // The queue entry keeps its old timestamp, so the next run tries the same
      // escalation again rather than waiting a day for a notice nobody got.
      log.error(
        `[reconciliation] Could not escalate payment ${record.intentId} (event ${record.eventId}): ${(error as Error)?.message}`,
      );
      continue;
    }

    record.lastEscalatedAt = now.toISOString();
    await cache.hset(RECONCILIATION_QUEUE_KEY, record.eventId, JSON.stringify(record));
    result.escalated.push(record.eventId);
    log.warning(
      `[reconciliation] Payment ${record.intentId} (event ${record.eventId}) ${situation} for ${hours}h; escalated to an admin.`,
    );
  }

  if (deferred > 0) {
    // Said out loud, and counted where the run's own numbers are: a pass that leaves records
    // behind is a pass that stopped early, and the only way a person can tell that from a quiet
    // queue is if the result says so. `waiting` is the field that already means "still queued".
    result.waiting += deferred;
    log.warning(
      `[reconciliation] The pass stopped at its ${Math.round((input.deadlineMs ?? PASS_DEADLINE_MS) / 1000)}s deadline with ${deferred} record(s) still to ask; the next pass starts at the first of them.`,
    );
  }

  return result;
};

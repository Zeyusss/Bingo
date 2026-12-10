// A chargeback whose webhook never arrived.
//
// The only thing between a `manual` refund row and a hand payout is the dispute stamp
// on the order: `handPayoutBlockedByDispute` reads the order's own columns and nothing
// else, and the queue, the settle route and the payout transaction all ask it that way.
// Those columns are written by the Stripe dispute handler and by nothing else, so a
// `charge.dispute.created` that never reached it - a delivery the provider gave up on,
// an endpoint that was down and refused the signature, a delivery that matched no order
// - leaves an order a person is asked to pay by hand with no stamp at all. Nothing
// downstream asks again: no job polls the provider for disputes, and the settle job only
// skips a row that is already stamped.
//
// This sweep closes that from the outside. It asks the provider about disputes on the
// orders queued for a refund and stamps the ones the handler never saw, with the same
// where and the same reason the handler writes, so the queue and the guard cannot tell
// the two writers apart and a later redelivery of the event is still a no-op.
//
// Two passes, because the queued statuses are not the whole class the handler's stamp
// covers. The loss is booked where a person closes the row rather than by the handler - the
// handler never writes `chargebackLostAt`, it only clears it on a win - so the rows that can
// carry a loss are the ones that went through the refund queue, and a dispute the webhook
// missed on a row outside that queue is a row no pass asked about. The second pass asks the
// complement of the first pass's status class, which makes the two disjoint by construction:
// each pass only marks rows its own where matched, so neither pushes the other's rows back
// on the shared `sweepAttemptedAt`. Each pass has its own page and logs the depth of its own
// queue every run, because the page size is a bound chosen without data and the depth is what
// lets a week of runs revise it.
//
// It is bounded in both directions, because both sides cost something: the page is
// capped, so a run asks the provider about at most twenty-five rows' worth of payments,
// and it is asked once per distinct payment intent on that page rather than once per
// order, since orders of one payment share their disputes.
//
// The page has to advance, and it cannot advance on the stamp alone. Most orders carrying a
// payment intent have no dispute at all, and those rows are the page's ordinary contents: they stay in
// this filter forever, because nothing about them changes, so a run that only reorders
// by `updatedAt` asks the same twenty-five payments again and never reaches the row the
// sweep exists to find. Every row a run asks about and leaves alone is therefore marked
// with `sweepAttemptedAt`, the column the abandoned-order sweep rotates its own page on
// for exactly this reason, and the page reads the never-asked rows first and the ones
// asked longest ago only after them. See `sweepAttemptedAt` in prisma/schema.prisma.
//
// Sharing that column with the abandoned-order sweep is deliberate. For the first pass it
// costs that sweep nothing in the ordinary case: its page is `status: pending_payment` for
// the abandon half and `status: abandoned` for the intent half, and the writers that put a
// row in this filter write `status: "Cancelled"` in the same update (utils/order-cancel.ts,
// `queueLostWebhookRefund`, utils/refund-obligations.ts), while the case route sets
// `manual_pending` only on an order a case decided, which is paid. That is not true of the
// second pass, whose ordinary case is every order outside the refund queue and therefore
// includes `pending_payment` and `abandoned` rows - the two statuses that sweep pages on - so
// it does mark rows that sweep reads. The cost is ordering rather than coverage, for both
// passes: such a row sorts behind the never-asked rows in that sweep's page instead of ahead
// of them, and is never skipped.
// The column's own meaning, "a sweep looked at this row and left it alone", is the same
// fact in both readers.
import { chargebackLossAbsentWhere, chargebackLossStampWhere } from "@packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { unset } from "@packages/libs/mongo/unset";

/**
 * How many queued refund rows one run looks at.
 *
 * Small on purpose: what the cap buys is a bound on provider calls per run, and the
 * oldest rows are the ones a person has been waiting on longest. A row that is stamped
 * leaves this filter; a row that is asked and left alone keeps its place and is marked
 * as asked, so the next run starts past it rather than on it again.
 */
export const DISPUTE_STAMP_SWEEP_PAGE = 25;

/**
 * How many of a payment's disputes one question reads.
 *
 * The provider lists them newest first and the sweep takes the first that is not a win.
 * One is not enough: a payment can carry a second chargeback after the first, and on a
 * payment whose newer dispute was won an older lost one would never be seen - the row
 * would then be marked as asked and rotate out of the head of the page, which is the
 * invisibility this sweep exists to end. Five covers the case that matters and is still
 * one provider call per payment.
 */
export const DISPUTE_STAMP_SWEEP_DISPUTES = 5;

export type DisputeStampSweepOrder = {
  id: string;
  paymentIntentId: string | null;
  refundStatus?: string | null;
};

export type DisputeStampSweepDeps = {
  orders: {
    findMany: (args: Record<string, unknown>) => Promise<DisputeStampSweepOrder[]>;
    updateMany: (args: Record<string, unknown>) => Promise<{ count: number }>;
    /**
     * How many rows a pass's own where matches, read so every run can say how deep its
     * queue is rather than only how much of it it took. Required, because a sweep whose
     * page size was chosen without a count has nothing else to notice it falling behind
     * with: the count is the measurement that makes the bound revisitable.
     */
    count: (args: Record<string, unknown>) => Promise<number>;
  };
  disputes: {
    list: (params: Record<string, unknown>) => Promise<{ data: Array<{ id: string; status?: string | null }> }>;
  };
  logger: {
    info: (...args: any[]) => void;
    warning: (...args: any[]) => void;
    error: (...args: any[]) => void;
  };
  now?: () => Date;
};

const SWEEP_SELECT = { id: true, paymentIntentId: true, refundStatus: true };

/**
 * The rows a run reads: a refund waiting for a person, and no stamp or loss on the order.
 *
 * `manual` is the hand-payout queue and `manual_pending` is the case settle route, which
 * pays the same money after a decision. `pending` is in it too, because the sweep that
 * settles pending refunds gives up on a row after a day and flips it to `manual` - and a
 * refund the bank has taken is exactly the row that must not be paid while that flip is
 * still ahead of it.
 *
 * Both absence arms are the handler's own: a stamp is `needsReconciliationAt`, and a
 * recorded loss is either column. `chargebackLossAbsentWhere` is shared with the guard's
 * readers rather than restated, and the stamp arm is the one `chargebackLossStampWhere`
 * builds.
 *
 * The status arm is not the handler's, and that was a gap this pass hid rather than
 * covered: the handler stamps whatever row the event names, while this pass asks only the
 * three statuses a refund is queued in. So a row this pass skips is not a row the handler
 * would also have left - it is a row nobody asked about at all. That is why there is a
 * second pass (`stampDisputesOutsideTheRefundQueue`) over the complement of this status
 * class, and why the two are written as complements rather than as two lists that happen
 * to differ: a row is asked by exactly one of them.
 */
export const QUEUED_REFUND_STATUSES = ["manual", "manual_pending", "pending"] as const;

export const disputeStampSweepWhere = () => ({
  isDeleted: false,
  // `manual` is the refund queue a person pays by hand, `manual_pending` is the case
  // settle route that pays the same money after a decision, and `pending` is the row
  // the unattended sweep still owns - it flips to `manual` after a day, so a dispute
  // that lands in that window must not be missed either.
  refundStatus: { in: [...QUEUED_REFUND_STATUSES] },
  paymentIntentId: { isSet: true, not: null },
  AND: [
    { OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }] },
    chargebackLossAbsentWhere(),
  ],
});

/**
 * How far back the second pass asks about orders.
 *
 * Card-network policy rather than a fact this repo knows: most chargeback reason codes run
 * about 120 days from the transaction, and this takes that with sixty days of margin, because
 * a window is not a promise that no dispute arrives after it and the cost of missing one is a
 * payment a person pays by hand with no stamp on it. It is not a guarantee either way; it is
 * the bound that makes the pass's class finite, and a finite class is what lets a cycle
 * finish. Raising it is one edit: a row it newly covers simply becomes eligible on the next
 * run, and nothing has to be backfilled.
 */
export const DISPUTE_STAMP_WINDOW_DAYS = 180;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The second pass: every order carrying a payment intent whose refund status is outside the
 * queue the first pass asks about, inside the window a dispute can still arrive in, and with no
 * stamp and no loss on it.
 *
 * What the pass promises, and no more: every order carrying a payment intent, inside the window
 * in which a dispute can still arrive, asked at least once per cycle. A cash-on-delivery order
 * carries no intent and is not in the class.
 *
 * The loss is booked where a person closes the row, not by the dispute handler: the handler
 * never writes `chargebackLostAt` at all - it only clears it on a win - and the one writer in
 * this service that stamps a loss is this sweep. So the rows that can carry a loss are the
 * ones that went through the refund queue, and a dispute the webhook missed on a row outside
 * that queue is a row no pass asked about. That is what this one is for.
 *
 * The status class is stated as the complement of the first pass's, not as a second list, so
 * the two cannot overlap: a row is asked by exactly one pass, and a pass only ever marks the
 * rows its own where matched. That is what makes sharing `sweepAttemptedAt` safe - neither
 * pass can push the other's rows back, because neither marks a row the other reads.
 *
 * The page size is the same 25 as the first pass, and it is a bound rather than a measurement:
 * there is no data behind it. What makes it revisitable is the depth every run logs - the
 * number of rows this where matches in total, not only the number taken.
 *
 * The arithmetic, so "at least once per cycle" can be checked rather than assumed: at 25 rows
 * and three runs an hour the pass takes 1,800 rows a day, so a cycle is depth/1,800 days and the
 * promise holds while the bounded class stays under 324,000 rows (1,800 x the 180-day window).
 * At 2,000 card-paid orders a day the class is 360,000, and rows age out of the window before
 * the page reaches them - so flat depth is not the test, under 324,000 is.
 *
 * One limit, on the loss axis rather than the status axis: the handler's own stamp where has a
 * second arm that matches a row carrying a loss belonging to a different dispute, and neither
 * pass asks about such a row. A second dispute landing missed on a payment that already carries
 * a recorded loss for an earlier one is therefore asked by neither pass, where the handler would
 * have stamped it. It is a coverage gap and not a money hole - the guard already blocks that row
 * and it is already on the queue - but "a row is asked by exactly one pass" is true of the status
 * axis and says nothing about the loss axis.
 */
export const disputeStampSweepOutsideQueueWhere = (now: Date) => {
  const { refundStatus: _queued, AND, ...rest } = disputeStampSweepWhere();
  const windowStart = new Date(now.getTime() - DISPUTE_STAMP_WINDOW_DAYS * DAY_MS);
  return {
    ...rest,
    // The complement goes in the same AND array as the pass's other clauses, never as a second
    // top-level AND, because a second AND replaces the first rather than joining it.
    AND: [
      ...(AND as Record<string, unknown>[]),
      {
        // Three arms, and the third is not decoration.
        //
        // What is measured: `notIn` against an ABSENT field, 0 matches, recorded for the
        // seller-ledger repair pass (optional-column-filters.spec.ts:470) - not for this
        // clause, and not about a null. What is not measured anywhere in this repo is `notIn`
        // against an EXPLICIT null, which is why the arm is written rather than inferred from
        // the notIn: it costs nothing if `notIn` does match a null, and it is the whole
        // difference if it does not.
        //
        // The null rows that matter here are the ones carrying no loss, because both passes
        // exclude a row that carries one on chargebackLossAbsentWhere. Checkout writes
        // `refundStatus: null` as the field's value on every order it creates
        // (payment.ts:1369, "written as null so the field exists"), and a decision or a
        // reconciliation close clears a status back to null (cases.ts:1236,
        // case-decision.ts:1672). The lost-chargeback cancel (order-cancel.ts:165) also writes
        // a null, but only on the branch that carries the loss, so those rows are excluded by
        // both passes and are not the case this arm is for.
        OR: [
          { refundStatus: { notIn: [...QUEUED_REFUND_STATUSES] } },
          ...unset("refundStatus").OR,
        ],
      },
      // The window, in the same AND array, in two arms: an order created inside it, and an order
      // delivered inside it. The second arm is not slack for delivery lag - a non-receipt
      // dispute's clock starts at the expected delivery date, so an order delivered long after
      // it was created can be inside its dispute window while its creation is outside the bound,
      // and this keeps it in the class for the full window after delivery. `deliveredAt` is
      // optional and absent on an order that never arrived, which the first arm covers.
      //
      // No index on `orders` serves this filter today. Measured on a seeded replica set (3,000
      // orders over two years, 335 matching), the planner takes a collection scan - 3,000
      // documents examined - with no index, with `[status, createdAt]`, with `[createdAt]`
      // alone and with `[deliveredAt]` alone, because the range sits under an $or beside a
      // $nin. Both single-field indexes together turn it into an OR of two index scans: 1,343
      // keys and 831 documents. Whether to add them is a schema change and a question about
      // how large the collection is, so it is a row rather than something this commit decides.
      {
        OR: [
          { createdAt: { gte: windowStart } },
          { deliveredAt: { gte: windowStart } },
        ],
      },
    ],
  };
};

/**
 * One page of rows to ask about: the ones no run has asked yet, then the ones asked
 * longest ago.
 *
 * Two queries rather than one sort on a nullable column, because where a missing value
 * sorts against a date is the database's rule and not ours. The abandoned-order sweep
 * learned that first and writes it the same way (order-lifecycle.job.ts, `sweepPage`).
 * Stating the two groups makes the order ours, and it is what keeps a page of rows whose
 * payments have no dispute from starving the one row that has one.
 */
const disputeStampSweepPage = async (
  deps: DisputeStampSweepDeps,
  page: number,
  where: () => Record<string, any> = disputeStampSweepWhere
): Promise<DisputeStampSweepOrder[]> => {
  const { AND, ...rest } = where();
  const absence = AND as Record<string, unknown>[];

  const neverAsked = await deps.orders.findMany({
    where: { ...rest, AND: [unset("sweepAttemptedAt"), ...absence] },
    select: SWEEP_SELECT,
    // The floor is the row that has waited longest: a queue a person is working through
    // oldest-first.
    orderBy: { updatedAt: "asc" },
    take: page,
  });
  if (neverAsked.length >= page) return neverAsked;

  const askedBefore = await deps.orders.findMany({
    where: { ...rest, sweepAttemptedAt: { isSet: true }, AND: absence },
    select: SWEEP_SELECT,
    orderBy: [{ sweepAttemptedAt: "asc" }, { updatedAt: "asc" }],
    take: page - neverAsked.length,
  });
  return [...neverAsked, ...askedBefore];
};

/**
 * Whether the provider's own status says the bank handed the money back.
 *
 * The three the dispute handler reads as a win on `charge.dispute.closed`
 * (controllers/order/orders.ts, `won`): won, warning_closed (an inquiry that closed
 * without a chargeback) and prevented (it never became one). The handler also reads
 * `charge.dispute.funds_reinstated` as a win, which the sweep cannot see from a status
 * alone - a reinstated dispute still reads whatever it read before - so a dispute the
 * provider reports as won here is passed over, and a payment is left alone only when
 * every dispute it lists is one of those. One whose money came back through a
 * reinstatement and still reads lost is stamped and left to the queue the way the
 * handler leaves it.
 *
 * Anything else - open, under review, a closed status that is not a clear outcome - is
 * not a win and keeps blocking, which is the handler's own default.
 */
export const disputeStatusIsWin = (status?: string | null): boolean =>
  ["won", "warning_closed", "prevented"].includes(String(status ?? "").trim());

/**
 * The provider reader, or a refusal.
 *
 * `stripe.disputes` arrives through a cast (the job passes `(stripe as any).disputes`),
 * so a client without that member - a different SDK shape, a stub in some configuration -
 * type-checks and then throws on every payment: the per-payment catch would turn that
 * into one warning per payment, every run, with nothing ever stamped and the run recorded
 * as a success. A missing reader is not a provider failure and must not be read as one,
 * so it is refused once, before anything is read or written, and the job records a failed
 * run.
 */
const disputeReader = (deps: DisputeStampSweepDeps): DisputeStampSweepDeps["disputes"] => {
  const reader = deps.disputes;
  if (!reader || typeof reader.list !== "function") {
    throw new Error(
      "[dispute-stamp-sweep] the provider client carries no dispute reader (stripe.disputes.list is missing), so no payment on the page can be asked about and nothing would ever be stamped. Nothing was read and nothing was written."
    );
  }
  return reader;
};

/**
 * Stamp the queued-refund orders whose payment has a dispute the handler never recorded.
 *
 * One provider call per distinct intent. A provider that cannot be read for one intent is
 * logged and skipped rather than failing the run: the other intents on the page are still
 * worth asking about, and the row keeps its place in the filter for a later run.
 *
 * The first dispute the provider does not report as won is the one stamped, and a payment
 * whose disputes were all won is left alone. A win is the one case where the stamp is
 * wrong rather than late: the money came back, the refund is owed again, and a stamp
 * would block the hand payout on a payment that is fine and send a person to reconcile
 * it. The handler's win arm clears exactly this stamp (`chargebackWinClearData`), so a
 * sweep that wrote it would be writing what the handler takes off.
 */
export type DisputeStampSweepPass = {
  page?: number;
  /**
   * The rows this pass asks about, built from the clock the pass reads. Defaults to the queued
   * refund class, which has no window: a queued refund is a queue, not a history.
   */
  where?: (now: Date) => Record<string, any>;
  /** What the pass is, in its own log line. The two passes are read side by side. */
  label?: string;
};

export const stampDisputesTheWebhookMissed = async (
  deps: DisputeStampSweepDeps,
  options: DisputeStampSweepPass = {}
): Promise<{
  looked: number;
  stamped: number;
  asked: number;
  won: number;
  failed: number;
  depth: number;
}> => {
  const page = options.page ?? DISPUTE_STAMP_SWEEP_PAGE;
  const where = options.where ?? disputeStampSweepWhere;
  const label = options.label ?? "queued refund rows";
  const now = deps.now ? deps.now() : new Date();
  const disputes = disputeReader(deps);
  // One clock for the bound and for the stamps, so a run's window and its writes cannot be
  // computed from two different moments.
  const whereAt = () => where(now);

  // How deep this pass's own queue is, every run, whether or not the page is full. The page
  // size is a bound chosen without data; this number is what turns it into something a week
  // of runs can revise, because a pass that takes its page out of a queue growing faster than
  // it drains shows up here as a number going up rather than as rows that quietly age.
  const depth = await deps.orders.count({ where: whereAt() });

  const queued = await disputeStampSweepPage(deps, page, whereAt);
  if (queued.length === 0) {
    deps.logger.info(
      `[dispute-stamp-sweep] ${label}: ${depth} candidate row(s) in total, none on this page; nothing to ask.`
    );
    return { looked: 0, stamped: 0, asked: 0, won: 0, failed: 0, depth };
  }

  // The provider is asked once per payment: orders of one intent share their disputes,
  // and a stamp is written by the payment, so one answer covers every order on it.
  const ordersByIntent = new Map<string, string[]>();
  for (const order of queued) {
    if (!order.paymentIntentId) continue;
    const ids = ordersByIntent.get(order.paymentIntentId) ?? [];
    ids.push(order.id);
    ordersByIntent.set(order.paymentIntentId, ids);
  }

  let stamped = 0;
  let asked = 0;
  let won = 0;
  // The asks the provider refused. Counted because a page where every ask failed read
  // nothing and stamped nothing: the caller has to be able to tell that run from one that
  // asked and found nothing to stamp, and the counts are the only thing that can.
  let failed = 0;
  // The rows a run asked about and left in the filter. They are marked as asked in one
  // write at the end, which is what makes the next page start past them.
  const askedAndLeft: string[] = [];

  for (const [intentId, orderIds] of ordersByIntent) {
    let listed: Array<{ id: string; status?: string | null }>;
    try {
      asked += 1;
      const found = await disputes.list({
        payment_intent: intentId,
        limit: DISPUTE_STAMP_SWEEP_DISPUTES,
      });
      listed = Array.isArray(found?.data) ? found.data : [];
    } catch (error: any) {
      // Not a failure of the run: the row keeps its place in the filter and the next run
      // asks again. Said as a warning because a provider that stays unreadable is how a
      // payment stays unstamped for a week.
      deps.logger.warning(
        `[dispute-stamp-sweep] could not read disputes for payment ${intentId}: ${String(error?.message ?? error)}. The orders on it keep their place in the queue.`
      );
      failed += 1;
      askedAndLeft.push(...orderIds);
      continue;
    }
    if (listed.length === 0) {
      askedAndLeft.push(...orderIds);
      continue;
    }
    // Newest first, and the first one the provider does not report as won is the one this
    // payment is stamped for: a win on the newer dispute says the money came back on that
    // one, not on the older chargeback the bank kept.
    const dispute = listed.find(
      (candidate) => Boolean(candidate?.id) && !disputeStatusIsWin(candidate.status)
    );
    if (!dispute) {
      // Every dispute on the payment was won, so the bank gave the money back on all of
      // them: there is no loss to record and the refund is owed again. The row is left
      // exactly as it is and only marked as asked.
      won += 1;
      deps.logger.info(
        `[dispute-stamp-sweep] every dispute on payment ${intentId} reads as won (${listed.length} listed); nothing is stamped on it.`
      );
      askedAndLeft.push(...orderIds);
      continue;
    }

    // The handler's own where and its own data. Keyed by the payment, because the
    // provider reports a dispute against the charge and one payment can cover several
    // orders: stamping one of them would leave its siblings payable by hand.
    const result = await deps.orders.updateMany({
      where: chargebackLossStampWhere(intentId, String(dispute.id)),
      data: {
        needsReconciliationAt: now,
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        reconciliationKind: "dispute",
        // A stamp from a dispute the handler never saw lands on a row that may already
        // carry a loss from an earlier dispute on the same payment. The figure is what
        // the hand-payout guard reads, so it is cleared with the marker, exactly as the
        // handler does: the row then says no loss is recorded on this payment and this
        // dispute is the one being stamped.
        chargebackLostAt: null,
        chargebackLostMinor: null,
        chargebackDisputeId: String(dispute.id),
        updatedAt: now,
      },
    });
    const count = result?.count ?? 0;
    stamped += count;
    if (count > 0) {
      deps.logger.warning(
        `[dispute-stamp-sweep] payment ${intentId} has dispute ${String(dispute.id)} and no stamp: ${count} order(s) were queued for a person, which is the delivery the provider's event never made.`
      );
    }
    // A row the stamp did not match stays in the filter, and a row nothing marked would
    // hold the head of the page. The mark's own filter drops the ones that were stamped,
    // so naming all of them here is safe.
    if (count < orderIds.length) askedAndLeft.push(...orderIds);
  }

  if (askedAndLeft.length > 0) {
    // The column the abandoned-order sweep rotates its page on, used here for the same
    // meaning: a sweep looked at this row and left it alone. The `needsReconciliationAt`
    // arm keeps it off a row that was stamped above - those have left the filter.
    const marked = await deps.orders.updateMany({
      where: { id: { in: askedAndLeft }, AND: [unset("needsReconciliationAt")] },
      data: { sweepAttemptedAt: now },
    });
    deps.logger.info(
      `[dispute-stamp-sweep] ${marked?.count ?? 0} order(s) asked about and left in the queue were marked as asked, so the next page starts past them.`
    );
  }

  deps.logger.info(
    `[dispute-stamp-sweep] ${label}: ${depth} candidate row(s) in total, ${queued.length} on this page, ${asked} payment(s) asked (${failed} unreadable), ${stamped} order(s) stamped, ${won} payment(s) whose dispute was won.`
  );
  return { looked: queued.length, stamped, asked, won, failed, depth };
};

/**
 * The second pass: the rows the first pass cannot see, asked by the same body.
 *
 * Its where is the complement of the first pass's status class, so the two are disjoint by
 * construction and each pass only marks rows its own where matched - neither pushes the
 * other's rows back on the shared `sweepAttemptedAt`. Same page, same provider question, same
 * stamp, its own log line and its own depth.
 */
export const stampDisputesOutsideTheRefundQueue = (
  deps: DisputeStampSweepDeps,
  options: DisputeStampSweepPass = {}
) =>
  stampDisputesTheWebhookMissed(deps, {
    ...options,
    where: (now: Date) => disputeStampSweepOutsideQueueWhere(now),
    label: "rows outside the refund queue",
  });

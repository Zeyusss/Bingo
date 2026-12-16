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
// It is bounded in both directions, because both sides cost something: the page is
// capped, so a run asks the provider about at most twenty-five rows' worth of payments,
// and it is asked once per distinct payment intent on that page rather than once per
// order, since orders of one payment share their disputes.
//
// The page has to advance, and it cannot advance on the stamp alone. Most paid orders
// have no dispute at all, and those rows are the page's ordinary contents: they stay in
// this filter forever, because nothing about them changes, so a run that only reorders
// by `updatedAt` asks the same twenty-five payments again and never reaches the row the
// sweep exists to find. Every row a run asks about and leaves alone is therefore marked
// with `sweepAttemptedAt`, the column the abandoned-order sweep rotates its own page on
// for exactly this reason, and the page reads the never-asked rows first and the ones
// asked longest ago only after them. See `sweepAttemptedAt` in prisma/schema.prisma.
//
// Sharing that column with the abandoned-order sweep is deliberate and costs that sweep
// nothing in the ordinary case: its page is `status: pending_payment` for the abandon half
// and `status: abandoned` for the intent half, and the writers that put a row in this
// filter write `status: "Cancelled"` in the same update (utils/order-cancel.ts,
// `queueLostWebhookRefund`, utils/refund-obligations.ts), while the case route sets
// `manual_pending` only on an order a case decided, which is paid. Where a writer ever
// leaves the status alone the cost is ordering, not coverage: the row sorts behind the
// never-asked rows in that sweep's page instead of ahead of them, and is never skipped.
// The column's own meaning, "a sweep looked at this row and left it alone", is the same
// fact in both readers.
import {
  chargebackLossAbsentWhere,
  chargebackLossIdsOf,
  chargebackLossIdsToName,
  chargebackLossStampWhere,
} from "@packages/utils/reconciliation-chargeback";
import { recomputeChargebackLoss } from "./chargeback-loss-rollup";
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
  };
  /**
   * The seller ledger, read-only, so a stamp that lands on a row which already carries a loss can
   * recompute the loss figure from the disputes the row names (row 2054). The sweep used to clear
   * those columns with the marker; the figure is now the sum of the ledger debits for the named
   * disputes, and this is the read that makes it derivable here rather than at the next close.
   */
  ledger: {
    findMany: (args: Record<string, unknown>) => Promise<
      Array<{ idempotencyKey: string; amountMinor: number; direction: string }>
    >;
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
 * builds, so a row this sweep skips is a row the handler's write would also have left.
 */
export const disputeStampSweepWhere = () => ({
  isDeleted: false,
  // `manual` is the refund queue a person pays by hand, `manual_pending` is the case
  // settle route that pays the same money after a decision, and `pending` is the row
  // the unattended sweep still owns - it flips to `manual` after a day, so a dispute
  // that lands in that window must not be missed either. `unverified` is a committed
  // refund whose provider answer has not been read: the money may already be back, and a
  // dispute that lands on it must be stamped like any other refund in the path.
  refundStatus: { in: ["manual", "manual_pending", "pending", "unverified"] },
  paymentIntentId: { isSet: true, not: null },
  AND: [
    { OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }] },
    chargebackLossAbsentWhere(),
  ],
});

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
  page: number
): Promise<DisputeStampSweepOrder[]> => {
  const { AND, ...rest } = disputeStampSweepWhere();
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
export const stampDisputesTheWebhookMissed = async (
  deps: DisputeStampSweepDeps,
  options: { page?: number } = {}
): Promise<{ looked: number; stamped: number; asked: number; won: number; failed: number }> => {
  const page = options.page ?? DISPUTE_STAMP_SWEEP_PAGE;
  const now = deps.now ? deps.now() : new Date();
  const disputes = disputeReader(deps);

  const queued = await disputeStampSweepPage(deps, page);
  if (queued.length === 0) return { looked: 0, stamped: 0, asked: 0, won: 0, failed: 0 };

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
    // The loss each of these orders carries before the stamp, read before the write below
    // overwrites `chargebackDisputeId`: a loss recorded before the id list existed has a figure, no
    // ids, and that column is its only identity (row 2054).
    const priorRows = (await deps.orders.findMany({
      where: { id: { in: orderIds } },
      select: {
        id: true,
        chargebackLossIds: true,
        chargebackLostMinor: true,
        chargebackLostAt: true,
        chargebackDisputeId: true,
      },
    })) as unknown as Array<{
      id: string;
      chargebackLossIds?: string[] | null;
      chargebackLostMinor?: number | null;
      chargebackLostAt?: Date | string | null;
      chargebackDisputeId?: string | null;
    }>;
    const priorById = new Map(priorRows.map((row) => [String(row.id), row]));

    const result = await deps.orders.updateMany({
      where: chargebackLossStampWhere(intentId, String(dispute.id)),
      data: {
        needsReconciliationAt: now,
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        reconciliationKind: "dispute",
        // The loss columns are not cleared here (row 2054). A stamp from a dispute the handler never
        // saw can land on a row that already carries a loss from an earlier dispute on the same
        // payment, and the figure is the roll-up of every dispute the row names - clearing it with
        // the marker, which is what this sweep used to do "exactly as the handler does", erased the
        // earlier loss and made the seller's revenue overstate by it. The id is named below and the
        // figure recomputed from the ledger, in that order.
        chargebackDisputeId: String(dispute.id),
        updatedAt: now,
      },
    });
    const count = result?.count ?? 0;
    // One order at a time: the ids to name include that order's own legacy dispute id, which an
    // updateMany over the payment cannot vary per row.
    for (const orderId of orderIds) {
      const prior = priorById.get(String(orderId)) ?? {};
      const toName = chargebackLossIdsToName(prior, String(dispute.id));
      if (toName.length > 0) {
        await deps.orders.updateMany({
          where: { id: orderId },
          data: { chargebackLossIds: { push: toName } },
        });
      }
      await recomputeChargebackLoss(
        // The sweep takes its dependencies as a narrow duck-typed surface rather than the Prisma
        // client, which is what makes it testable without a database. The rollup reads the same two
        // models through it.
        { orders: deps.orders, ledger_entries: deps.ledger } as unknown as Parameters<
          typeof recomputeChargebackLoss
        >[0],
        {
          orderId: String(orderId),
          ids: [...chargebackLossIdsOf(prior), ...toName],
          now,
        },
      );
    }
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
    `[dispute-stamp-sweep] ${queued.length} queued refund row(s), ${asked} payment(s) asked (${failed} unreadable), ${stamped} order(s) stamped, ${won} payment(s) whose dispute was won.`
  );
  return { looked: queued.length, stamped, asked, won, failed };
};

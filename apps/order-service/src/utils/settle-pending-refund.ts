import type { Prisma } from "@prisma/client";
// Settles one cancelled order whose refund is still "pending". Moved out of
// order-lifecycle.job.ts unchanged, so it can be loaded without the cron, lock and
// provider-client imports that module carries: the job re-exports it.
import { unset } from "@packages/libs/mongo/unset";
import { chargebackLossAbsentWhere } from '@packages/utils/reconciliation-chargeback';
import { hasProviderRefundRefusal, orderTotalMinor, refundUnverifiedTransition, sameNumberAsRead, settledMarkerFor, UNVERIFIED_REFUND_NOTE } from './order-refund-record';
import { settledRefundMovement } from "@packages/utils/settled-refund-movement";
import { formatEgp } from '@packages/utils/currency';
import { refundPayoutPrice } from '@packages/utils/order-status';
import { recordOrderEventIn, recordOrderEventOnly } from './order-events';
import { buyerRefundCopy, refundMethodFor, type BuyerRefundState, type SettleState } from './buyer-refund-copy';
import { notifyAdminRefundNeedsManual as notifyAdminRefundNeedsManualNotification } from './refund-notifications';
import type { AmountRefusal, RefundIssuedAnswer, RefundManualReason, RefundProviderState } from './processRefund';
// The one list of answers that mean the provider was asked and gave no usable state.
import { answerHasNoState } from '@packages/utils/refund-manual-reason';
import { refundPromiseKey } from '@packages/utils/refund-promise-key';
import { refusalStampOf, refundRefusalKindOf } from '@packages/utils/refund-refusal';
import { readOrderLog } from "./order-log-rows";
import { isSendableRefundMinor } from "@packages/utils/cancel-refusal";
import { stateOf } from "@packages/utils/refund-in-flight";

const REFUND_MANUAL_AFTER_MS = 24 * 60 * 60 * 1000;
// How long to wait after each attempt before the next one, counted from the
// later of the last attempt and the cancellation. The first retry needs no wait
// of its own: the sweep only looks at orders cancelled REFUND_CHECK_DELAY_MS
// ago. After the last value the order waits for the 24h manual cutoff.
const REFUND_RETRY_BACKOFF_MS = [0, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000];

/**
 * The statuses a settle write may move, as the origins a row can arrive in: a row already in the
 * machine, or the owed-and-unread row the sweep now selects - a cap and no status, which a cancel
 * door writes when it could not read the provider.
 *
 * It has to be here and not only on the marking write. Two arms run before the attempt claim, which
 * is the write that names `pending` for a row that has none: the day-old hand-over and the unread
 * provider's mark. Pinned to `pending` alone they miss that row, the row keeps no status, and the
 * sweep selects it again on the next pass - selected, refused, re-selected for ever, which reads as
 * a stuck queue rather than as a bug.
 *
 * Inside an AND, because `unset` answers an OR of its own and a second top-level OR key is replaced
 * by the marker pin beside it rather than merged.
 *
 * THE ARGUMENT LIST IS LOAD-BEARING FOR MONEY, and it is not a convenience for the callers. It
 * decides which statuses a settle write may move at all, and the figure pins beside it do not cover
 * for it: a pin refuses a row whose figure MOVED between the read and the write, so a settled row
 * whose figure never moved would pass both guards if `refunded` or `disputed` were added to one of
 * these lists. What it would do then is flip a row the provider already paid to `manual` - a hand
 * payout recorded as owed on money that has gone back.
 *
 * Five writes in this file move a row to `manual`, and four of them pin the figure as well: the
 * day-old hand-over, the unread provider's mark, the arm for an order owed a refund it was never
 * priced for, and the nothing-to-refund arm. The middle two did not pin until the pin was added for
 * the reason above - they were the two whose only guard this list was.
 *
 * The fifth is the provider-refusal arm inside the retry catch, the one that records
 * `refundProviderRefusedAt` and `refundRefusalKind: "refused_send"`. It pins the status and no
 * figure: its write matches `{ id, refundStatus: "pending" }` and nothing else. That is enough here,
 * and the reason belongs in this paragraph because the guard is not the one the other four carry -
 * the arm can only fire on a row still `pending`, so the settled row a figure pin exists to refuse
 * cannot match it at all. This paragraph said "the four writes ... all pin the figure", which was
 * false in both halves: there are five, and the one where the figure pin is missing is the arm a
 * person's hand refund is recorded by.
 *
 * What keeps the hazard latent rather than live is the population, not these writes: both feeders
 * select `pending`, `unverified`, or a cap with no status at all (`pendingRefundSweepWhere` in
 * order-lifecycle.job.ts, and the same gate in settle-pending-refund.cli.ts), so no settled row
 * reaches any of the four today. Widening that population is the change that would put this list
 * back on its own, and it has to be measured before it is made.
 */
export const refundableFrom = (...statuses: string[]) => ({
  OR: [{ refundStatus: { in: statuses } }, { AND: [unset('refundStatus')] }],
});

// The seller's side of a refund this job settles, in the same commit as the status.
//
// A delivered order refunded through the delivery-dispute route is left Cancelled with
// refundStatus "pending" (`resolveDeliveryDispute` in `orders.ts` writes that status on its own
// arm), so that route's own sync did not run: it only
// fires when the refund settled at the moment the operator decided. The order then says
// "refunded", the refund reservation hold stops, and the reversal is what replaces it.
//
// The two used to be separate writes: the status first, then a quiet sync that recorded its
// own failure and left the row for the repair sweep - which runs every thirty minutes and
// skips any order touched in the last thirty, so the shop could read the seller's share as
// available for up to an hour. Both now commit together, and a ledger write that cannot land
// rolls the status back with it: the order stays "pending", the sweep looks again on its next
// run, and the provider is re-read rather than assumed.
//
// This is the one contract change in this file: the injected client must be able to open a
// transaction (`$transaction`), because the status write and the reversal are one commit.
// Every caller in the tree passes Prisma, which can.
const recordSettledRefund = async (
  db: any,
  orderId: string,
  initialData: Record<string, unknown>,
  /**
   * The payment this money moved on, when the caller knows it.
   *
   * It is the only identity an entry with no provider refund id has: `countedMovementClaim` matches
   * such an entry on the payment and the amount, and an entry written without one can only ever
   * answer `entry_names_no_payment` - a refusal, not a match. The other two movement writers record
   * it (`cases.ts`, `order-refund-record.ts`); this one did not, so the money it settles could not
   * be matched by payment at all. Both callers hold `order.paymentIntentId`, so the field states
   * what the write knows rather than what it happened to receive.
   *
   * Required, and nullable, on purpose. A default of `null` would leave this row's own defect one
   * refactor away: a third caller would compile, inherit the silence, and every gate would stay
   * green - which is exactly the state this field was added to end. Required, the next writer has
   * to type `null` or pass a payment, and that is a decision at the call rather than a default
   * here. Nullable because a Stripe order carries no payment intent, and that null is a fact about
   * the order rather than an omission by the caller.
   */
  paymentIntentId: string | null,
  /**
   * The refund ids this write counts. Refused here, inside the write's own transaction, rather
   * than from the row the sweep loaded: the failure arm writes the marker and the tombstone and
   * deliberately leaves refundStatus alone, so the status compare-and-set below cannot see a
   * failure that lands between the load and this write - and the id it just failed would then be
   * raised by a claim decided from the stale row. The window is one write wide; a read in the
   * same transaction closes it.
   *
   * Not a where clause: Prisma cannot say "this list does not contain X" against a document whose
   * list field is absent, and an omitted String[] is absent, not empty, which is most rows.
   */
  refundIds: string[] = [],
  /**
   * What this write moved, for the order's own log.
   *
   * The sweep settles a refund and, until row 1985, told only its own columns: the buyer's page
   * folds the order's log for its money line, so an order the provider paid through this sweep read
   * "we have not been able to confirm this refund yet" over money that was back. The event is
   * appended in this write's transaction, after the columns it describes, so the two commit together
   * or not at all.
   *
   * The caller supplies the figure in every arm except the one that passes `settledMarker`, and
   * there the writer derives it from `fresh` - the row this transaction read - and the event states
   * that figure. It is derived there rather than passed in because that arm's marker is a remainder
   * of the order's total, and a remainder priced from the row the sweep was handed is priced from a
   * read the marker clause below cannot see: that is how a marker that rose in the window took a
   * stale remainder on top of itself.
   *
   * The contract, stated rather than enforced here: `settlement?: { at: Date; amountMovedMinor:
   * number } | { at: Date; pricedByWriter: true }`. The arm that sends money passes the first, the
   * arm that derives its figure passes the second. `amountMovedMinor` is optional today only so
   * this cut could land without touching the type at both call sites, and a bare `{ at }` - a
   * future arm copying the markerless shape - would write an event stating a figure the write did
   * not move. The union is the close: it makes that omission a type error for every shape,
   * including the increment branch `{ increment: X }`, which a runtime refusal on the absolute
   * shape would let through.
   */
  settlement?: { amountMovedMinor?: number; at: Date },
  /**
   * The figure `refundedMinor` stood at when the caller read the order.
   *
   * This write sets that column absolutely, priced from the caller's load, so without a pin a
   * writer that raises it between the load and this write has its figure replaced while the event
   * appended below claims `total - the stale read` - an overstatement, and nothing would red. It is
   * the same hazard, and the same clause, as the marker pin below: `raiseRefundedMinorToTotal`
   * increments the column (`order-refund-record.ts`, called from `createOrder`,
   * `resolveDeliveryDispute`, `settleManualOrderRefund` and `cancelOrder` in `orders.ts`), so a raise
   * landing in this window is an increment this absolute write would erase.
   *
   * Absent means the caller has no figure to pin - the write then behaves as it did, which is what
   * a caller that did not load the row needs; every caller here loads it.
   */
  refundedMinorAsRead?: number | null,
  /**
   * The figure the marker must end at, priced inside this write's own transaction.
   *
   * The retry arm that records a refund the provider already paid out prices the marker from
   * `total - refundSettledMinor`, off the row the sweep was handed. That row is a read taken
   * before this transaction, and the marker clause below is pinned to the read taken inside it -
   * so a marker that rises in that window satisfies the pin, and a remainder computed against the
   * older figure lands on top of the newer one: the marker records more settled than the order is
   * worth, and a later hand payout is priced from it.
   *
   * Given this figure, the remainder is computed here, from `fresh`, so the number and the pin it
   * is written under come from one read. The movement entry and the order's own event then state
   * what this write moved rather than what the caller expected it to move.
   *
   * Absent means the caller prices the marker itself, which is every other arm: they write a
   * figure the provider was asked for, not a remainder of the order's total.
   *
   * Two forms, and a caller must pick one. The absolute form names the figure the marker must
   * end at, and only a caller that can price a remainder of the order's total knows it. The
   * delta form names what this pass asked the provider to send, which is a figure the row's own
   * remainder does not always equal: a cap below the total asks for the cap. Both are priced
   * against the read this transaction takes, so neither can be a figure the caller read before
   * it; what differs is the quantity, not the read.
   *
   * Neither figure may be absent and both may not be given: `never` on the other's field makes
   * that a type error at the call rather than a runtime fallback here, because a writer that
   * silently picked one would price the marker from the wrong quantity - which is the defect
   * both forms exist to close.
   */
  settledMarker?:
    | { toTotalMinor: number; amountMovedMinor?: never; statusBefore: string | null }
    | { amountMovedMinor: number; toTotalMinor?: never; statusBefore: string | null },
): Promise<{ count: number }> => {
  let data = initialData;
  const { syncSellerLedgerInTransaction } = require("./seller-ledger-write");
  return db.$transaction(async (tx: Prisma.TransactionClient) => {
    const writtenMarker = (data as any)?.refundSettledMinor;
    const writtenMovedMinor =
      typeof writtenMarker === 'number'
        ? Math.max(0, Math.round(Number(writtenMarker)))
        : Math.max(0, Math.round(Number(writtenMarker?.increment ?? 0)));
    // The row is read whenever the ids or the identity need it: the ids to refuse one already
    // counted, and the identity to know the figure this write lands on - and whenever the caller
    // gave a total to price the marker against, because that figure is the row's remainder and
    // only this read knows what the row holds now.
    const fresh =
      refundIds.length > 0 || writtenMovedMinor > 0 || settledMarker !== undefined
        ? await tx.orders.findUnique({
            where: { id: orderId },
            select: { refundSettledIds: true, refundFailedIds: true, refundSettledMinor: true },
          })
        : null;
    const settledIds: string[] = Array.isArray(fresh?.refundSettledIds) ? fresh.refundSettledIds : [];
    const failedIds: string[] = Array.isArray(fresh?.refundFailedIds) ? fresh.refundFailedIds : [];
    if (refundIds.some((id) => settledIds.includes(id) || failedIds.includes(id))) {
      return { count: 0 };
    }
    // The identity this settle records, so the marker's list is the account of what it counted even
    // when the provider named no refund: the order and the figure it settled, which cannot repeat.
    //
    // The figure is the one the write LEAVES, not the increment it carries. A part-then-rest
    // sequence settles two equal halves often enough that keying on the increment would read the
    // second half as the first one counted twice and skip it - the money uncounted while the caller
    // reports the order refunded. The raise path's order arm keys on the figure it lands on for the
    // same reason, so the two writers agree.
    //
    // Only for a write that moves the figure - an identity recorded for money this write did not add
    // is the list and the marker stating different things - and only when the provider named no
    // refund, because a refund id is already its own identity and the refusal above covers it.
    const markerBeforeMinor = Math.max(0, Math.round(Number(fresh?.refundSettledMinor ?? 0)));
    // The figure this write moves: the caller's when it priced one, and otherwise what is left
    // between the total and the marker THIS transaction read. The two reads cannot drift apart
    // when there is only one of them.
    // Three sources, and the caller's form names which one: the figure it priced itself (no
    // marker), the delta it sent (`amountMovedMinor`, what this pass asked the provider for),
    // and otherwise what is left between the total and the marker THIS transaction read. The
    // last two are priced against that read, so neither can be computed from a figure the row
    // has already left.
    const movedMinor =
      settledMarker === undefined
        ? writtenMovedMinor
        : settledMarker.amountMovedMinor !== undefined
          ? Math.max(0, Math.round(Number(settledMarker.amountMovedMinor)))
          : Math.max(0, Math.round(Number(settledMarker.toTotalMinor)) - markerBeforeMinor);
    if (settledMarker !== undefined) {
      // Built here rather than by the caller for the reason the parameter gives: the marker's
      // arm (increment on a row that has one, absolute on a row that has none) is decided from
      // this read, and the figure it moves is the one computed just above.
      //
      // The landing figure is the one each form names, and the two forms are the same quantity
      // written two ways: an absolute caller knows where the marker ends, a delta caller knows
      // only what this pass moved, so its landing is the figure this transaction read plus that
      // delta. `settledMarkerFor` is handed the landing either way, and its arm is decided by
      // the read, never by which form the caller picked.
      const landingMinor =
        settledMarker.amountMovedMinor !== undefined
          ? markerBeforeMinor + movedMinor
          : Math.max(0, Math.round(Number(settledMarker.toTotalMinor)));
      data = {
        ...data,
        ...settledMarkerFor({
          currentMarker: fresh?.refundSettledMinor ?? null,
          statusBefore: settledMarker.statusBefore,
          amountMovedMinor: movedMinor,
          committedTotalAfterMinor: landingMinor,
          now: settlement?.at ?? new Date(),
          refundIds,
        }).data,
      };
    }
    const landedMinor =
      typeof writtenMarker === 'number' ? Math.max(0, Math.round(Number(writtenMarker))) : markerBeforeMinor + movedMinor;
    const movement =
      movedMinor > 0
        ? settledRefundMovement({
            refundId: refundIds.length === 1 ? refundIds[0] : null,
            amountMinor: movedMinor,
            landedMinor,
            paymentIntentId,
          })
        : null;
    if (movement) data = { ...data, refundSettledMovements: { push: [movement] } };
    const marked = await tx.orders.updateMany({
      // Two things protect this write, and neither is an id clause in the where. The status
      // clause is the compare-and-set: a row a sweep or a person moved meanwhile matches
      // nothing and writes nothing. The ids are refused just above, from the row this same
      // transaction read - not from the row the sweep loaded, which is why the read is here at
      // all - because Prisma's "does not contain" filter excludes a document whose list field
      // is absent, and an omitted String[] is absent, not empty.
      //
      // This function used to take a `claim` parameter for the second of those, and no caller
      // ever passed it: the clause was described in a comment and present in no where. It is
      // gone rather than wired, because a second claim mechanism nothing exercises is worse
      // than the one refusal that does.
      where: {
        id: orderId,
        // The statuses this write may move. `pending` and `unverified` are rows already in the
        // machine; the third arm is the owed-and-unread row the sweep now selects - a cap with no
        // status, which a cancel door writes when it could not read the provider. The destination is
        // named by the caller's `data`, never inferred from the origin here: two origins that collapse
        // into one destination is how a fourth status would arrive unnoticed.
        // In an AND, not a top-level OR. `sameNumberAsRead` below answers an absent marker with
        // its own `{ OR: [...] }`, and a second top-level OR key is replaced by it rather than
        // merged - so the status compare-and-set disappeared on exactly the rows whose marker is
        // null, which is every fresh one. Measured, not reasoned: with the OR at the top level a
        // row another writer had moved to `refunded` took this write.
        AND: [
          {
            OR: [
              { refundStatus: { in: ["pending", "unverified"] } },
              { AND: [unset("refundStatus")] },
            ],
          },
          // The column this write overwrites, pinned to what the caller read. Inside the AND array
          // for the reason the status clause is: `sameNumberAsRead` answers an absent column with
          // its own `{ OR: [...] }`, and a second top-level OR key is replaced by the first rather
          // than merged. A raise that lands in the window is an increment on this column
          // (`raiseRefundedMinorToTotal` in `order-refund-record.ts`), and an absolute write that did
          // not pin it would replace the raised figure instead of refusing. Only when the caller has
          // a figure to pin.
          ...(refundedMinorAsRead === undefined ? [] : [sameNumberAsRead("refundedMinor", refundedMinorAsRead)]),
        ],
        // The marker as this transaction read it. The movement this write appends names the figure
        // the marker stands at once it lands, priced from that read, so a marker that moved in
        // between would leave the entry naming a figure the row has already left. Pinned, that
        // write misses and the run reports a skip; the next run names the figure it finds.
        ...sameNumberAsRead("refundSettledMinor", fresh?.refundSettledMinor),
      },
      data,
    });
    if (marked?.count !== 1) return marked ?? { count: 0 };
    await syncSellerLedgerInTransaction(orderId, tx, { refundEventId: "reconciled" });
    // No money moved, so there is no money fact to log: a row whose marker already stands at the
    // total settles to a zero payout, and an event saying so would key on the figures it did not
    // move - two such rows build the same string, and the second append on the same row would meet
    // the key it wrote and throw. Skipping keeps that row settleable on every sweep, and `full` is
    // already right without it, because the marker is at the total.
    const eventMovedMinor = settlement?.amountMovedMinor ?? movedMinor;
    if (settlement && eventMovedMinor > 0) {
      // The figures the event states, read back from the row this transaction just wrote: the
      // marker it landed on decides `full`, and the order's own total is what that is measured
      // against. `orderTotalMinor` scales the major-unit column, the same helper the marker write
      // above used, so the two cannot disagree about the total.
      const after = await tx.orders.findUnique({
        where: { id: orderId },
        select: { refundSettledMinor: true, total: true },
      });
      const markerAfterMinor = Math.max(0, Math.round(Number(after?.refundSettledMinor ?? 0)));
      const totalMinor = orderTotalMinor(after?.total);
      const ids = (refundIds ?? []).filter((id) => typeof id === "string" && id.length > 0).sort();
      const settledInOrderLog = await recordOrderEventIn(
        tx,
        {
          orderId,
          kind: "refund_settled",
          actorType: "system",
          actorId: null,
          // The sweep's own identity, so it cannot collide with the case's events
          // (`case-decision:<case>[:<gen>]`, `case-settled:<case>:<gen>`) and a retry appends
          // nothing. The provider's refund ids are the identity of the money when it names them;
          // a row whose provider answer carried none is keyed on the figures this write moved,
          // which are the same on a retry because the row is `refunded` by then and the sweep does
          // not select it again.
          //
          // That argument covers retries, not time: an order with no total records 0 here, so two
          // separate settlements on two such rows would build the same string. The string is not
          // unique on its own, and nothing relies on it being so - the row's status is what keeps a
          // second settlement from happening at all, and this key is what keeps the same settlement
          // from being written twice.
          //
          // Two means refuse the second write, and the status clause is the first of them: the
          // compare-and-set in `recordSettledRefund` matches only a row still `pending` or
          // `unverified`, so a row another writer moved between the load and this write matches
          // nothing, the function returns before it reaches this append, and no event is written.
          // The duplicate-key read is the second.
          discriminator:
            ids.length > 0
              ? `sweep-settled:${ids.join("+")}`
              : `sweep-settled:marker:${eventMovedMinor}:${markerAfterMinor}`,
          at: settlement.at,
          data: {
            amountMinor: eventMovedMinor,
            full: totalMinor > 0 && markerAfterMinor >= totalMinor,
            // No case decided this money: the sweep settles what the provider already paid or has
            // just been asked to pay, and the case id is the hand payout's field.
            caseId: null,
            // The provider's own refund when this write counted exactly one; a list of them is not
            // a key, and the event says so rather than naming the first. This field is identity kept
            // for a reconciliation that does not read it today: the fold reads only `amountMinor` and
            // `full`, the replay and the jobs do not touch it, and none of the three UIs does either.
            // Both writers of this event - this sweep and the hand settle - send it, and nothing
            // consumes it yet.
            //
            // On the multi-refund path the payload carries none of the identity: two refunds and zero
            // refunds both write null here, and there is no id field or list beside it. The ids do
            // exist on the order row - `settledMarkerFor` pushes them onto `orders.refundSettledIds`
            // in this same write - and they are joined into the discriminator as
            // `sweep-settled:<id>+<id>`, which is an identity key and not a list: nothing parses it
            // back (order-state.ts:487 says no reader depends on it). So a reconciliation that needs
            // the ids reads the order row, not this log.
            refundKey: ids.length === 1 ? ids[0] : null,
          },
        },
        {
          // The row this event describes, as this write left it: the status and the committed
          // figure the settle set. A row another writer moved is not described by this event, and
          // the writer's own duplicate-key read is the second refusal.
          where: {
            id: orderId,
            refundStatus: "refunded",
            refundedMinor: (data as any).refundedMinor,
          },
          data: {},
        },
      );
      if (settledInOrderLog.count !== 1) {
        // Committing the columns without the event is the defect this append closes, so the
        // transaction rolls back rather than recording a settlement the order's log does not carry.
        throw new Error(
          `order ${orderId}: the settled refund could not take its refund event, so nothing was recorded`,
        );
      }
    }
    return marked;
  });
};

/**
 * The fields this sweep reads, in one place, because the cron job and the CLI both
 * feed settlePendingRefund and a field left out of one of them is not a type error:
 * the row simply arrives without it, reads as undefined, and the amount a person
 * still owes is priced from a zero. `refundSettledMinor` is the one that decides
 * that figure, so a projection that drops it pays the buyer again for money the
 * provider already sent - silently, because every test hands over a whole object.
 */
/**
 * What an order records when the provider could not be read.
 *
 * Not the refusal sentence, and deliberately not a payment instruction: this row
 * may already have its money back, and a note that reads "settle it by hand" is how
 * a buyer gets paid twice for one order. It is the operator sentence, and a spec
 * asserts it carries no instruction to pay.
 */
/**
 * How long an unverified refund is asked about before a person is told.
 *
 * The refusal clock is a day for every amount, and it cannot be reused here: a
 * refusal means the money is definitely still owed, so waiting costs the buyer
 * time; an unverified row means we do not know, so waiting costs the operator a
 * look and costs nobody the money twice - until somebody settles it by hand.
 *
 * So the window is set by what the wait is worth. Bands, not a formula, because
 * the number has to be arguable out loud:
 *   - up to 500 EGP: a day. The sweep asks again every 30 minutes anyway, and a
 *     refund this size is not worth pulling a person in before the refusal clock
 *     would have.
 *   - up to 5,000 EGP: 8 hours. Enough passes for an outage to clear, short enough
 *     that a stuck row is seen inside the working day it happened in.
 *   - above 5,000 EGP: 2 hours. At this size a provider that has not answered for
 *     two hours is an incident, and the exposure is the order, not the delay.
 * The bounds are multiples of the sweep's 30-minute cadence so a band edge does not
 * depend on when the job happens to fire.
 */
export const refundVerifyPatienceMs = (amountMinor: number): number => {
  const minor = Math.round(Number(amountMinor ?? 0));
  // A figure that is not finite is not a small refund, and it is not a large one either. The bands
  // are a guess about exposure, and an unpriceable total is not evidence of exposure at all - so it
  // takes the longest wait rather than falling through to the 2-hour incident band, which would page
  // a person about a size nobody measured. `Math.max(0, NaN)` is NaN, so the clamp has to come after
  // this test, not before it: every `<=` against NaN is false, which is how the unknown reached the
  // incident band in the first place.
  if (!Number.isFinite(minor)) return 24 * 60 * 60 * 1000;
  const bounded = Math.max(0, minor);
  // Orders store no currency and the platform is EGP-only, so these bands are EGP by
  // construction and there is no currency to branch on: a currency rule here would be
  // a rule about a column that does not exist. Multi-currency is its own schema change
  // and does not belong in a refund cut.
  if (bounded <= 500 * 100) return 24 * 60 * 60 * 1000;
  if (bounded <= 5000 * 100) return 8 * 60 * 60 * 1000;
  return 2 * 60 * 60 * 1000;
};

/**
 * The note an unverified row carries once a person has been told.
 *
 * It is the dedupe marker for the escalation, the same way "manual" is for the
 * refusal: the escalation writes it, and only a row still carrying the plain note
 * escalates, so one stuck refund tells an operator once and keeps being retried.
 */
export const UNVERIFIED_REFUND_ESCALATED_NOTE =
  'The provider could not be read, so we do not know whether this refund went through. A person has been told and the sweep keeps asking the provider. Do not settle this by hand until the provider answers.';

/**
 * What the row says when the provider answered that it will not send this refund.
 *
 * The sentence names the fact and the route: asking again cannot change a permanent refusal, so the
 * refund is a person's job from the first look rather than after a day of retries.
 */
export const PROVIDER_REFUSED_REFUND_NOTE =
  'The payment provider refused the refund request permanently, so asking again cannot change the answer: this refund has to be sent another way, by a person.';

/**
 * What the row says when the provider's own record could not be read, and asking again will not
 * change that.
 *
 * A second sentence rather than a reword of the one above, because the same stamp records two
 * different facts. `refundProviderRefusedAt` is written when the provider refuses the refund STATE
 * CHECK - nothing was sent - and when it refuses the SEND. The sentence above is true of the second
 * and false of the first, so the arm that knows which one it has picks the sentence. This one says
 * nothing was sent, and sends the person to the provider's own record before they pay by hand.
 */
export const PROVIDER_UNREADABLE_REFUND_NOTE =
  "The payment provider's own record could not be read, and asking again cannot change that: nothing was sent, so this refund has to be sent by a person - who should check the provider's dashboard first, in case a refund is already there.";

export { UNVERIFIED_REFUND_NOTE } from './order-refund-record';

export const PENDING_REFUND_SELECT = {
  id: true,
  // The number the buyer's refund sentence names the order by. This projection is shared with
  // the CLI, so both paths carry it or neither does.
  orderNumber: true,
  userId: true,
  paymentMethod: true,
  paymentIntentId: true,
  total: true,
  // The two states the sweep selects are not the same question, and the step below
  // decides between them from this field. Left out of the projection, every row
  // arrives looking like "pending" and an unverified row would be counted as an
  // attempt against a provider nobody has managed to ask.
  refundStatus: true,
  updatedAt: true,
  refundAttempts: true,
  // The refusal stamp, so the day-long hand-over can tell a row that arrived with one from a row it
  // is writing the first one on. Without it in the projection that arm cannot see the difference and
  // clears a stamp it did not write.
  refundProviderRefusedAt: true,
  // The kind travels with the stamp for the same reason the stamp travels: a write that carries a
  // refusal the row arrived with must carry what kind of refusal it was, or the readers that ask
  // which one are answered by an absence.
  refundRefusalKind: true,
  refundLastAttemptAt: true,
  // Read for one thing: naming the unverified transition's event so a second one
  // cannot collide with the first.
  stateVersion: true,
  refundedMinor: true,
  refundNote: true,
  refundOwedMinor: true,
  refundSettledMinor: true,
  // The loss columns the sweep's where now asks about. The projection is shared with the
  // CLI and with every reader of a row this sweep hands on, and a projection that cannot
  // see the loss cannot show that the exclusion is doing anything: the row would read as
  // an ordinary owed refund with no way to tell it from one the bank already returned.
  chargebackLostAt: true,
  chargebackLostMinor: true,
  // The marker this row's cap was written beside, so the reader can tell money that
  // settled since the cap from money that settled before it (row 1300).
  refundSettledBaseMinor: true,
  // The two id lists, so the refusal below can be decided from the row the sweep already
  // loaded. Prisma leaves an omitted String[] absent in the document, and its "does not
  // contain" filter excludes an absent field - so a where-side claim refuses the rows this
  // sweep exists to settle.
  refundSettledIds: true,
  refundFailedIds: true,
} as const;

export type PendingRefundOrder = {
  id: string;
  /** The order's short number, when the row carries one. */
  orderNumber?: string | null;
  /** "pending" or "unverified": which question this row is. */
  refundStatus?: string | null;
  userId?: string | null;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  total: number;
  updatedAt: Date;
  refundAttempts?: number | null;
  refundLastAttemptAt?: Date | null;
  // The refusal stamp: written by a pass the provider refused, and carried - never cleared - by the
  // day-long hand-over, which has to tell a row that arrived stamped from one it is writing the first
  // stamp on. Read through `refusalStampOf`, which is the only place that names the column.
  refundProviderRefusedAt?: Date | string | null;
  // What is already recorded against the order, and the last thing the provider
  // said. Both are read by the sweep and written back into the queue row.
  refundedMinor?: number | null;
  refundNote?: string | null;
  refundOwedMinor?: number | null;
  // The money that has actually gone back. The amount a person still owes is
  // measured against it, because the recorded cap never moves once written.
  refundSettledMinor?: number | null;
  // The refunds the marker counts, and the ones the provider reported failed. Both are
  // absent on most documents - Prisma writes neither unless a caller passes one - so every
  // reader of them goes through `?? []`.
  refundSettledIds?: string[] | null;
  refundFailedIds?: string[] | null;
  // The loss the close records. Declared because the mover guards itself: a row the bank
  // already took back must not be claimed, whether it arrived from the sweep, from the
  // manual CLI, or from a caller not yet written.
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  // Read for one thing: naming the unverified transition's event so a second one
  // cannot collide with the first.
  stateVersion?: number | null;
};

export type SettleRefundDeps = {
  prisma: any;
  refundAlreadyIssued: (order: {
    id?: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total?: number;
  }) => Promise<RefundIssuedAnswer>;
  // The second question, asked only when the first one says a refund is live:
  // has the provider actually paid it out? "live" counts a refund that is still
  // moving, which is not money the buyer has back.
  /**
   * The provider's state, with the ids of the refunds it was decided from. The sweep records
   * which refunds the settled marker counts, so it asks for them here rather than reading the
   * provider a second time; `refundAtProvider` in processRefund.ts answers this shape.
   */
  refundStateAtProvider: (order: {
    id?: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total?: number;
  }) => Promise<{ state: RefundProviderState; refundIds: string[] }>;
  // The send takes the order and its options as two arguments, which is the signature the
  // real `processRefund` has. It was declared here as one object, and the job passes the
  // real function straight in - so every option this sweep set landed on the order and was
  // read as nothing: `providerChecked` never reached the check it turns off, and the figure
  // this sweep computed never reached the send. A double answers whatever shape it is
  // handed, which is why the specs agreed with the wrong contract for as long as they did.
  processRefund: (
    order: {
      id: string;
      paymentMethod: string | null;
      paymentIntentId: string | null;
      total: number;
    },
    // The sweep asked refundAlreadyIssued itself before it got here, so the send must not
    // list the same intent again in one pass. And the figure it moves is what this row
    // still owes, not what the order cost.
    options?: { amountMinor?: number; providerChecked?: boolean; idempotencyKey?: string },
    // `manual` and `manualReason` are declared because the sweep branches on them: an
    // unread provider is its own state, and the type said the answer could not carry
    // the fact that made it manual. The specs never saw it - the injected double
    // answers whatever the test hands it - and the typecheck did.
  ) => Promise<{
    refunded: boolean;
    pending?: boolean;
    /** The provider's id for the refund this send issued, when it issued one. */
    refundId?: string;
    manual?: boolean;
    manualReason?: RefundManualReason;
    /**
     * Set when the send refused the figure it was handed before asking anyone. Declared here for
     * the same reason as `manualReason`: the sweep branches on it, and a type that cannot carry the
     * fact is a branch the compiler cannot check.
     */
    refusedAmount?: AmountRefusal;
    message: string;
  }>;
  // warning is optional: a caller that passes a two-method logger keeps working,
  // and the line it would carry (an alert with no admin to send it to) is the
  // one this job must not lose.
  logger: {
    info: (message: string) => void;
    warning?: (message: string) => void;
    error: (message: string) => void;
  };
  now?: number;
};

/**
 * What the provider last said about this order's refund, from the two reads this pass made.
 *
 * `answer` is the pre-flight "is a refund already live" read and `paidOut` is the state read below
 * it, and between them they answer the one question a `manual` row could not: whether the provider
 * may still send this money. The mapping is here, as a function, because it is the whole content of
 * the `refundProviderState` column and a wrong arm of it is a buyer told the opposite of what is
 * happening to their money.
 *
 * `none` is a fact about the order and not about a reply: no refund is live for it. Two routes reach
 * that fact and it is the same fact - a provider answered that it holds no refund, or the payment
 * method means nothing could be live, which is a cash order returning `not-issued` without asking
 * anyone (`processRefund.ts:607-610`). The hand-payout sentence is chosen from this value, so a
 * comment that names who established the fact instead of what the fact says builds that sentence on
 * the wrong thing.
 *
 * `unknown` is a provider that was asked and gave no usable reading, so it may already be sending
 * this money. `null` is no reading at all: the row predates the column, or nothing has asked yet -
 * to a reader those are one thing, which is why that row is left silent rather than given a
 * sentence.
 */
export const providerStateOnHandOver = (
  answer: RefundIssuedAnswer,
  paidOut: RefundProviderState,
): RefundProviderState | null => {
  // The pre-flight read found a live refund, so the state read below it is the answer.
  if (answer === 'issued') return paidOut;
  // Nothing is live for this order, and the money is a person's to send. Either a provider answered
  // that it holds no refund, or the payment method means nothing could be live - a cash order comes
  // back `not-issued` from the arm above without anyone being asked, and both routes are the same
  // fact to the sentence that reads it. This is the arm that separates a hand-over from a wait.
  if (answer === 'not-issued') return 'none';
  // Asked and not answered, either for now or for good; or answered with a refund whose share
  // nothing can attribute to this order. `unknown` is the honest reading and the one that keeps a
  // person from settling money the provider may already have sent, and it is the same answer the
  // doors write for the same four facts - `answerHasNoState` is the one list they all read
  // (`NO_STATE_ANSWER_REASONS`, packages/utils/refund-manual-reason.ts), so a fifth fact is one
  // edit rather than four.
  if (answerHasNoState(answer)) return 'unknown';
  return null;
};

/**
 * Settles one cancelled order whose refund is still "pending".
 *
 * A refund that fails at the cancel time used to be confirmed once and then
 * left: the buyer was told it "will be settled shortly" while nothing retried,
 * and a day later the order was quietly flipped to "manual" with a single
 * admin notice. Now a definite "no refund at the provider" is retried with
 * backoff, the buyer is told the truth at every state, and the seller and
 * admin notices stay.
 *
 * Only a definite "no refund" is retried. When the provider answers something
 * that is not this order's to act on - a partial refund of its share, or refunds
 * that cannot be attributed to it - a retry could pay the buyer twice, so it
 * waits for a person. When the provider could not be read at all, nothing is
 * decided in either direction: no attempt is counted, nobody is told, and the
 * next sweep asks again, because an outage says nothing about the money.
 */
export const settlePendingRefund = async (
  order: PendingRefundOrder,
  deps: SettleRefundDeps,
): Promise<{ state: SettleState }> => {
  const now = deps.now ?? Date.now();
  const db = deps.prisma;
  const attempts = order.refundAttempts ?? 0;
  const cash = refundMethodFor(order) === "cash";
  const price = refundPayoutPrice(order);
  const owedMinor = price.owedMinor;
  // The refusal stamp the row arrived with, read through the module that owns the column. Used by the
  // day-long hand-over below, which must carry it rather than clear it.
  const refusalStamp = refusalStampOf(order);

  // The buyer is told about a refund state, never about finished strings: a
  // branch cannot reach them with wording of its own, so a third copy cannot
  // appear here.
  const notifyBuyer = async (state: BuyerRefundState) => {
    if (!order.userId) return;
    // The method decides which words are true. A cash refund is handed over by a
    // person: there is no provider to accept it and no statement it can appear on.
    // Omitted, this call answers "card" for every order it sends.
    const { title, message } = buyerRefundCopy[state]({
      orderId: order.id,
      orderNumber: order.orderNumber,
      method: refundMethodFor(order),
      // The state here is what the provider answered on this attempt: "refunded" is a settled
      // refund, "pending" is one it took and has not settled.
      moneyBack: state === "refunded",
    });
    try {
      await db.notifications.create({
        data: {
          title,
          message,
          creatorId: order.userId,
          receiverId: order.userId,
          redirect_link: `/order/${order.id}`,
        },
      });
    } catch (notifyError) {
      deps.logger.error(
        `[order-lifecycle] Could not notify the buyer of order ${order.id} about its refund: ${notifyError}`,
      );
    }
  };

  // A manual refund is invisible otherwise: the sweep selects `pending`, `unverified` and the
  // owed-and-unread row - a cap with no status - so an order that lands in `manual` sits in the
  // queue with nobody told. This said the sweep "only scans pending", which was the first of those
  // three and not the set. Every arm that puts an order there calls this, because the buyer's
  // message says the team has been told and that has to be true of every arm.
  const notifyAdminRefundNeedsManual = async (message: string, title: string) =>
    notifyAdminRefundNeedsManualNotification({
      db,
      logger: deps.logger,
      orderId: order.id,
      title,
      message,
      tag: 'order-lifecycle',
    });

  // Count the attempt before the provider is called: a crash mid-call then
  // moves the next attempt back instead of retrying on every run. The claim is
  // conditional on the attempt count and the pending status, so two runners
  // cannot both act on the same order.
  const claimAttempt = async () => {
    // One AND array, not two: a second top-level AND replaces the first, which is the defect this
    // same file was carrying on the marking write. The first clause is the two origins this claim
    // may take - a row already in the machine, and the owed-and-unread row the sweep now selects.
    // Claiming that row is what enters it, and the write names `pending` in its data rather than
    // inferring a status from the origin: every arm below pins `pending`, so a row that entered any
    // other way would be selected, claimed, and then refused by every write that follows, which is
    // the stuck queue this loop exists to end. The loss clause is here rather than left to the
    // caller because the mover asks the loss itself: the sweep's where excludes a lost row and the
    // CLI reads the same projection, but a guard at the thing that reads the row is what stops the
    // next caller being written without one, and `chargebackLossAbsentWhere` is an AND of two OR
    // clauses, so it belongs inside this same array.
    const claimed = await db.orders.updateMany({
      where: {
        id: order.id,
        AND: [
          { OR: [{ refundStatus: 'pending' }, { AND: [unset('refundStatus')] }] },
          ...(attempts === 0
            ? [unset('refundAttempts'), unset('refundLastAttemptAt')]
            : [{ refundAttempts: attempts }]),
          chargebackLossAbsentWhere(),
        ],
      },
      data: { refundStatus: 'pending', refundAttempts: attempts + 1, refundLastAttemptAt: new Date(now) },
    });
    return claimed.count === 1;
  };

  // 1. Has the money already moved?
  //
  // A throw here is not an answer either: the check itself failed, which is the
  // same fact as the provider being unreadable and is handled the same way.
  let answer: RefundIssuedAnswer = 'provider-unreadable';
  try {
    answer = await deps.refundAlreadyIssued({
      id: order.id,
      paymentMethod: order.paymentMethod,
      paymentIntentId: order.paymentIntentId,
      total: order.total,
    });
  } catch {
    answer = 'provider-unreadable';
  }

  // "issued" answers "is a refund live", which counts one the provider is still
  // moving. Whether the money is back is a second question, and only the second
  // one may close the order: writing "refunded" on a pending or requires_action
  // refund told the buyer their money was returned, took the row out of this
  // sweep, and left nothing watching a refund that can still fail.
  let paidOut: RefundProviderState = 'unknown';
  let paidOutRefundIds: string[] = [];
  if (answer === 'issued') {
    try {
      const providerAnswer = await deps.refundStateAtProvider({
        id: order.id,
        paymentMethod: order.paymentMethod,
        paymentIntentId: order.paymentIntentId,
        total: order.total,
      });
      paidOut = providerAnswer.state;
      paidOutRefundIds = providerAnswer.refundIds ?? [];
    } catch {
      /* unknown: nothing is written on a guess */
    }
  }

  // Both figures this arm writes are priced from the order's total, and neither is a figure when it
  // cannot be priced: `refundedMinor` would hold NaN and `movedMinor` would too, in the two columns a
  // later decision reads as money. The write is refused and named rather than skipped, and the arm is
  // left to fall through - the day-old hand-over below is what puts a person on the row, and a
  // `return` here would keep that hand-over from ever running on this row.
  if (answer === 'issued' && paidOut === 'succeeded' && !Number.isFinite(orderTotalMinor(order.total))) {
    deps.logger.error(
      `[order-lifecycle] Order ${order.id}: the provider says the refund was paid out, but the order's total cannot be priced, so the figures this write records cannot be computed. Nothing was written; the row keeps its status and a person has to price it from the payment record.`,
    );
  }
  if (answer === 'issued' && paidOut === 'succeeded' && Number.isFinite(orderTotalMinor(order.total))) {
    // The money did move; only the status write was lost.
    const recordTotalMinor = orderTotalMinor(order.total);
    const marked = await recordSettledRefund(db, order.id, {
      // The reservation and the note belong to a refund that was still waiting:
      // the money is back, so both go with it. The queue excludes refunded rows,
      // so no reader sees the residue today - this is the record, not a reader.
      refundStatus: 'refunded',
      refundedMinor: recordTotalMinor,
      refundOwedMinor: null,
      refundSettledBaseMinor: 0,
      refundNote: null,
      // This arm sends nothing: the provider already holds the refund and this write only records it.
      // It cannot read the amount either - `refundAtProvider` answers the state and the refund ids,
      // and no figures - so the figure this write prices is the order's remainder, which is a
      // choice between two ways of being wrong rather than a measurement. The remainder overstates
      // on a row whose cap sits below it; the cap understates whenever the provider paid the whole
      // remainder. The hand
      // payout is priced from the marker (caseHandRefundPrice), so an understatement there is a
      // double pay, while an overstatement is a figure no reader pays on. The remainder is the quiet
      // direction.
      //
      // The base is 0 here and not null, and this is the one write that departs from
      // "a cleared cap clears its base with it". To caseHandRefundPrice a null base does
      // not mean zero: it means the row was written before the column existed, and the
      // whole marker is then read as money that settled before the decision. On a row this
      // write has just settled that prices the entire decision as still owed, which is the
      // double pay the marker was added to prevent - measured on the same row, base null
      // answers owed 30000 and base 0 answers covered 30000. 0 states what is true of this
      // write: the money arrived after any decision on the row, and the cap this clears goes
      // in the same data, so nothing is left for a baseline to be a baseline of. A base and
      // a live cap never coexist: every writer that sets a cap sets the base beside it (`cancelOrder`
      // in `order-cancel.ts`, `settlePendingRefund` in this file, and the refund recorder in
      // `orders.ts`), and every other clear sets both to null.
      // The marker is NOT built here. Its figure is the order's remainder, and a remainder priced
      // from the row this function was handed is priced from a read taken before the transaction
      // that writes it - while that write's marker clause is pinned to the read taken inside it.
      // A marker that rises in that window would then satisfy the pin and take a remainder computed
      // against the figure it has already left, landing past the order's total. So the figure and
      // the arm both come from the transaction's own read: see `settledMarker` on the writer.
    }, order.paymentIntentId ?? null, paidOutRefundIds, { at: new Date(now) }, order.refundedMinor, {
      toTotalMinor: recordTotalMinor,
      // "pending" is what this write finds, not what the row said when it was read:
      // recordSettledRefund matches only a row whose status is still "pending", so a row
      // that moved in the gap matches nothing and writes nothing. Taking this from the
      // loaded row would let a stale read decide what the write means.
      statusBefore: 'pending',
    });
    if (marked.count === 1) {
      // The buyer was told we would say when it clears, so say it. Only the run
      // that actually flips the order writes, so this lands once.
      await notifyBuyer('refunded');
      // The log is the only record that a provider-side refund was reconciled,
      // so it sits inside the count with the notice: a miss means another writer
      // moved the order off "pending" between the read and the write, and this
      // run reconciled nothing. A wrong log leaves no trace of being wrong.
      deps.logger.info(`[order-lifecycle] Reconciled refund for order ${order.id}: refunded at the provider.`);
      return { state: 'refunded' };
    }
    // The answer follows the count, because the count is the only thing that says this run
    // recorded anything. A miss here is another writer moving the row off "pending" in the gap,
    // or a marker that already counts this figure: nothing was written, and answering "refunded"
    // over it tells the caller about a settlement this run did not make - the sentence the
    // independent reviewer refused this cut for.
    //
    // It falls through rather than returning so the day-old hand-over below still runs: a row
    // that no run can settle is a person's job, and that arm is the only thing that says so.
    deps.logger.error(
      `[order-lifecycle] Order ${order.id} was confirmed refunded at the provider, but the write that records it did not land: another writer moved the row off "pending", or the marker already counted this figure. Nothing was recorded by this run; the row keeps its status and the next run looks again.`,
    );
  }

  if (answer === 'issued') {
    // A refund is live at the provider but the order is not closed on it. The
    // row keeps its "pending" status so the sweep looks again, and the hand-over
    // below still takes it once a day has passed.
    //
    // "We looked and it is in flight" and "we could not look" are different
    // facts, and only the first one says anything about the money: a single
    // message covering both sends whoever reads it during an incident after the
    // wrong thing.
    if (paidOut === 'inflight') {
      deps.logger.info(
        `[order-lifecycle] Order ${order.id} has a refund the provider has accepted but not paid out yet (in flight); leaving refundStatus "pending".`,
      );
    } else if (paidOut === 'none') {
      deps.logger.info(
        `[order-lifecycle] Order ${order.id} had a live refund when the recovery check ran, but the provider no longer shows one; leaving refundStatus "pending" for the next sweep.`,
      );
    } else {
      deps.logger.error(
        `[order-lifecycle] Order ${order.id} has a refund live at the provider, but the provider could not say whether it has paid it out; nothing is written and refundStatus stays "pending".`,
      );
    }
  }

  // 2. Over a day with no confirmed refund: this is a person-with-keys job now.
  // "manual" is the dedupe marker, so the admin and the buyer are told once.
  //
  // Deliberately keyed on "pending" alone, and that now has to be said about two rows rather than
  // one. An unverified row is a provider nobody could read, and "manual" is the state a person
  // settles from - moving it here would turn "we could not ask" into "pay this by hand" after a
  // day, which is the double pay this whole state exists to stop. The owed-and-unread row is the
  // same fact in a different column: no status means nobody has asked the provider yet, and this
  // arm's clock is `updatedAt`, which on that row was set by the cancellation and not by an
  // attempt. Taking that origin here handed the row to a person after a day with the provider
  // never asked, and recorded the whole cap as a hand payout on a pass whose own note said the
  // refund could not be confirmed - measured, not argued. The row is not stranded: the claim below
  // writes `pending` in the same pass when the provider answers "not issued", and when it cannot be
  // read the unread mark owns the row and escalates. Unverified has its own
  // escalation above, and it keeps the row retryable.
  if (order.updatedAt.getTime() < now - REFUND_MANUAL_AFTER_MS) {
    // Preserve a recorded commitment. A hand-off cannot infer one from the total.
    const totalMinor = orderTotalMinor(order.total);
    // Keep an existing commitment on an invalid-total row, but do not turn it into a new cap.
    const capRecorded =
      owedMinor !== null && isSendableRefundMinor(owedMinor) &&
      (price.kind !== "commitment" || isSendableRefundMinor(totalMinor));
    // `pending` alone, not `refundableFrom`, and that is the whole of this arm's safety. Its clock is
    // `updatedAt`, and on an owed-and-unread row that timestamp was set by the cancellation, not by
    // an attempt: taking that origin here would hand a row to a person after a day without the
    // provider ever having been asked, and record the full cap as a hand payout on a pass whose own
    // note says the refund could not be confirmed. "We could not ask" must not collapse into "pay
    // this by hand". The row is not stranded by this: if the provider answers "not issued" the claim
    // below writes `pending` in the same pass and this arm finds it on the next one, and if the
    // provider cannot be read the unread mark owns the row and its own escalation puts a person on it.
    // The figure this arm commits, or null when it commits none. Named once so the write and the
    // log entry that describes it cannot disagree about whether there was a commitment: the writer
    // below is chosen by this same value, so an arm that writes no figure appends nothing and an
    // arm that writes one cannot append nothing.
    const committedFigureMinor =
      price.kind === "cap" && isSendableRefundMinor(totalMinor) ? totalMinor : null;
    // What this arm ADDS to the column, not the figure the column ends at. The write sets the
    // figure, but the log's `committedMinor` is a sum of events: appending the absolute figure on a
    // row that already carried one counts the earlier commitment twice, and the fold then reports
    // more committed than the column holds. The allocation arm has always appended the movement.
    const committedBeforeMinor = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
    const committedMovementMinor =
      committedFigureMinor === null ? 0 : Math.max(0, committedFigureMinor - committedBeforeMinor);
    // The provider's last words, read above, in the form the column takes. A row handed over without
    // a reading writes neither column, which is what a row written before the columns existed reads as.
    const providerState = providerStateOnHandOver(answer, paidOut);
    // The write and the log entry that says what the write says, in one commit. The claim is
    // written as a literal at the call: the refund-status census reads the data object it is
    // handed, and a claim built in a const and passed by name is a write that census cannot see.
    const marked = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      const written = await tx.orders.updateMany({
        // The figure the movement is measured from is pinned to what this pass read. Without it a
        // writer that raises `refundedMinor` between the read above and this write has its figure
        // replaced by the absolute total, while the event appended below claims `total - the stale
        // read` - an overstatement, and nothing would red. The same guard the reconciliation clear
        // and the cancel route state with `sameNumberAsRead`.
        where: {
          id: order.id,
          AND: [{ refundStatus: 'pending' }, sameNumberAsRead('refundedMinor', order.refundedMinor)],
        },
        // A person owes this money, so the order records the amount committed: a
        // case must not decide the same total again on top of it.
        data: {
          refundStatus: 'manual',
          // The hand-off writes a manual obligation of its own, and no provider refused it, so a stamp it
          // is not writing goes with the state it described rather than pairing with this one. What it
          // must not do is clear a stamp the row arrived with: that stamp is a provider's refusal, and
          // deleting it leaves the row reading as a plain hand-over whose reason was never recorded - the
          // defect this row is about, one door over.
          refundProviderRefusedAt: refusalStamp,
          // A CARRY, NOT A DECISION. This arm refused nothing, so it must not decide what the row's
          // refusal was - it carries the kind the row arrived with. Gating it on the stamp was a claim
          // this arm never read: a refused CHECK writes the kind and no stamp by design, so the gate
          // dropped exactly the rows whose kind was the only record of the refusal.
          refundRefusalKind: (order as any).refundRefusalKind ?? null,
          // The provider's last words, typed, and the age of them - the one fact this arm used to
          // leave behind in `refundNote`, which the next failed attempt overwrites. Both keys are
          // written on every hand-over: null is a reading too, and it says nobody asked, which is
          // what a row written before the columns existed says.
          refundProviderState: providerState,
          refundProviderReadAt: providerState !== null ? new Date(now) : null,
          // Only when the total prices a refund, which is not the same question as whether it is a
          // finite number: a stored negative is finite, so this arm wrote it into refundedMinor as a
          // negative reservation - money that went back, recorded as minus 250.00 - and a stored zero
          // wrote a reservation of nothing. The door asks this question with the same predicate, so the
          // two cannot drift apart.
          // An unpriced row must not acquire a commitment from the order total on hand-off.
          ...(committedFigureMinor !== null ? { refundedMinor: committedFigureMinor } : {}),
          // Why the queue row exists, written with the status that puts it there - or no cap at all,
          // with the base cleared beside it, when there is no figure to write.
          // The sweep priced this cap from the row; a row with no figure records no source either.
          refundOwedMinor: capRecorded ? owedMinor : null,
          ...(capRecorded ? { refundOwedSource: "cap" } : {}),
          // The marker this cap is measured from, written with it.
          refundSettledBaseMinor: capRecorded
            ? Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)))
            : null,
          // The provider's own last words when there are any: a queue row with a
          // blank reason is worse than no queue.
          refundNote: !capRecorded
            ? 'The refund could not be confirmed for more than a day, and this order has no figure that can be priced from its total, so the amount has to be priced from the payment record before it is settled.'
            : cash
              ? 'The cash refund was not handed over within a day, so a person has to hand it back and record it.'
              : refusalStamp
                ? // The row arrived carrying a refusal, so the sentence that says why it is here is that
                  // refusal's own note. "Nobody could confirm it for more than a day" is false here: the
                  // provider answered, plainly, and nothing was going to ask again.
                  (order.refundNote ?? PROVIDER_REFUSED_REFUND_NOTE)
                : order.refundNote
                  ? `The refund could not be confirmed for more than a day. ${order.refundNote}`
                  : 'The refund could not be confirmed with the payment provider for more than a day, so a person has to settle it.',
        },
      });
      if (written.count !== 1) return written;
      // The append is on the arm that wrote the figure, chosen by the same value the column
      // is written from: an arm that wrote none appends nothing, and this one cannot skip it.
      if (committedFigureMinor !== null) {
        await recordOrderEventOnly(tx, {
          orderId: order.id,
          kind: 'refund_committed',
          actorType: 'system',
          discriminator: 'manual-handoff-cap',
          position: 'rowVersion',
          at: new Date(now),
          data: { amountMinor: committedMovementMinor },
        });
      }
      return written;
    });
    if (marked.count !== 1) {
      // A row that arrived with no status misses here by design, and that miss is not "another
      // writer moved it": this arm is pinned to `pending`, and what enters such a row is the attempt
      // claim further down. Returning skipped would leave it selected, refused and re-selected for
      // ever - the loop this arm is narrowed to avoid creating. So only a row that arrived with a
      // status is treated as having moved underneath this write.
      if (order.refundStatus) return { state: 'skipped' };
    } else {
      deps.logger.error(
        `[order-lifecycle] Order ${order.id} is Cancelled but its refund could not be confirmed for more than a day; marked refundStatus "manual".`,
    );
    await notifyAdminRefundNeedsManual(
      cash
        ? `Order ${order.id} was cancelled more than a day ago and its cash refund has not been handed over. Nothing refunds it automatically: a person has to hand the cash back to the buyer and record it.`
        : `Order ${order.id} was cancelled more than a day ago, but no refund could be confirmed at the payment provider. Check Stripe and settle the refund manually.`,
      // This one does ask for a hand settlement, so it keeps the title that says so.
      'Cancelled order refund needs manual settling',
    );
      await notifyBuyer('manual');
      return { state: 'manual' };
    }
  }

  // A live refund is never issued again, and nothing is written for it here: the
  // sweep looks again on its next run.
  if (answer === 'issued') return { state: 'pending' };

  // Through the one normaliser: a padded "unverified" is still unverified, and reading the raw
  // column means the row never gets the told-once notice this line exists to send.
  const alreadyUnverified = stateOf(order.refundStatus) === 'unverified';
  // A row whose refund has been unread longer than its amount is worth waiting for gets a person
  // told once. One function rather than two arms, because the two paths that can leave a row
  // unverified - the provider answering "unreadable", and a send that refuses the figure - must not
  // disagree about whether anyone is told. Called from both, so a refusal on an unverified row is
  // not the silent every-thirty-minutes loop it would otherwise be: that row skips the attempt
  // claim, so its backoff never advances and nothing else in this function writes for it.
  //
  // The clock is the event's own timestamp, and it can be nothing on the row. `orders.updatedAt` is
  // @updatedAt, so a write moves it on every pass and a clock read off the row never aged: the band
  // was never reached and no person was ever told. The event is written once, on the transition, and
  // nothing rewrites it - which is the only version of this clock that ages. Both id types (see
  // order-log-rows.ts): the clock is read off an event, and an event the typed read cannot see is an
  // escalation that never fires.
  //
  // Nothing happens for a row that is not unverified: there is no transition event to date it, and
  // the write below is pinned to the unverified note, so this is safe to call on any path.
  const escalateUnreadableRefund = async () => {
    if (!alreadyUnverified) return;
    const markedAt =
      (await readOrderLog(db, order.id, { match: { kind: 'refund_unverified' }, direction: 'desc', take: 1 }))[0] ?? null;
    // A row already unverified with no event behind it cannot be produced by this code - the status
    // and its event commit together - so there is no clock to read and nothing is escalated on a
    // timestamp invented here.
    const markedAtMs = markedAt?.at ? new Date(markedAt.at).getTime() : null;
    if (markedAtMs === null) return;
    // The clock starts when the money was committed, not when this row happened to be marked: a
    // refund that sat pending for a day before the provider first failed to answer has already
    // been unread for that day, and starting the band at the transition would make every row wait
    // its full patience again. The commitment is the newest `refund_committed` event at or before
    // the transition; a row with none falls back to the transition itself, which is the only clock
    // that exists for it.
    const committed = (
      await readOrderLog(db, order.id, { match: { kind: 'refund_committed' }, direction: 'desc', take: 1 })
    )[0] ?? null;
    const committedMs = committed?.at ? new Date(committed.at).getTime() : null;
    const unverifiedSince =
      committedMs !== null && committedMs <= markedAtMs ? committedMs : markedAtMs;
    if (now - unverifiedSince < refundVerifyPatienceMs(orderTotalMinor(order.total))) return;
    // THE MARKER IS THE ONLY NOTE THIS MATCHES ON, and it is the escalated one (row 4378). The match
    // used to require the PLAIN sentence, which made the guard's population depend on a field three
    // other writers own: `markUnverified` takes a note, and a caller that passes a truer sentence put
    // a row in `unverified` that this equality could never see - so `count` was 0, the function
    // returned, and the operator was never told. An equality that misses looks exactly like a row that
    // was already escalated: no error, no log line, no count to notice.
    //
    // Matching everything EXCEPT the escalated sentence inverts that: the only rows this skips are the
    // ones a previous pass already escalated, which is the dedupe the guard wants, and a row carrying
    // any other sentence - the plain one or a caller's truer one - is escalated. Rows already annotated
    // before this fix were invisible to the old match and are found by this one.
    //
    // The second arm is `isSet: false` and not `null`, and that is this repo's measured rule for this
    // database (`optional-column-filters.spec.ts`, taken from a real mongod): a clause naming null does
    // not match a document where the key was never written, and the NOT form does not either - only
    // `isSet: false` does. `{ refundNote: null }` would have read as "the absent row is escalated" while
    // matching nothing, which is the shape the optional-column guard exists to catch.
    const escalated = await db.orders.updateMany({
      where: {
        id: order.id,
        refundStatus: 'unverified',
        OR: [
          { refundNote: { not: UNVERIFIED_REFUND_ESCALATED_NOTE } },
          { refundNote: { isSet: false } },
        ],
      },
      data: { refundNote: UNVERIFIED_REFUND_ESCALATED_NOTE },
    });
    if (escalated.count !== 1) return;
    // THE ROW'S OWN SENTENCE GOES INTO THE NOTICE, read before the write above replaces it (row 4378).
    // The caller that passes a note is writing one of two facts - the money moved and our record of it
    // failed, or the provider could not be read at all - and those send a person to opposite actions.
    // The `refund_unverified` event carries `{ amountMinor }` and no text, so the note is the only
    // record of which one happened: overwriting it with the marker without quoting it would trade
    // silence for a wrong sentence, which on this path is worse. The same idiom as the day-old
    // hand-over above: "The refund could not be confirmed for more than a day. ${order.refundNote}".
    const rowNote =
      typeof order.refundNote === 'string' && order.refundNote.trim() !== '' && order.refundNote !== UNVERIFIED_REFUND_NOTE
        ? order.refundNote.trim()
        : null;
    const amountLabel =
      owedMinor !== null && Number.isFinite(owedMinor) ? formatEgp(owedMinor / 100) : 'an amount this row cannot price';
    const sweepsSince = String(Math.max(0, Math.round((now - unverifiedSince) / (30 * 60 * 1000))));
    // THE LEAD CLAUSE AGREES WITH THE FACT THE ROW CARRIES, AND OUR WORDS ARE NOT THE ROW'S. A row
    // escalated with a caller's note was READ and answered - the recording failed - so "the provider
    // could not be read" is false on that path, and it is the wrong job for the person who acts on it:
    // one asks the provider, the other fixes the record. The stored note is QUOTED and our instruction
    // stands outside the quotation, because an operator has to be able to tell where the row's sentence
    // ends - unquoted, ", so nothing may be settled by hand yet" reads as part of what the row says.
    // The sweep count is on both paths: how long the row has been sitting matters most where the money
    // moved and the recording failed.
    const message = rowNote
      ? `Order ${order.id} has a refund of ${amountLabel}, ${sweepsSince} sweeps since the last answer, and the row's own note says why it needs a person: "${rowNote}". Nothing may be settled by hand yet; the sweep keeps asking.`
      : `Order ${order.id} has a refund of ${amountLabel} that the payment provider could not be read for, ${sweepsSince} sweeps since the last answer. The provider has not said whether the money went back, so nothing may be settled by hand yet; the sweep keeps asking.`;
    await notifyAdminRefundNeedsManual(
      message,
      // Not the manual-settling title: this escalation exists to stop a hand settlement on money
      // that may already have gone back, and an operator who reads only the list must not be told
      // to do the one thing this forbids.
      'Refund could not be verified - do not settle by hand',
    );
  };

  // The pending -> unverified transition, and only the transition. One function because two paths
  // can reach it - the sweep's own unreadable read and a send that comes back unreadable - and two
  // copies of a transition are two chances to disagree about the note, the discriminator or the
  // event that dates the clock. The claim is "pending", so a pass that finds the row already
  // unverified appends nothing and cannot rewrite the clock; the column write and the event commit
  // together, so a row that says "unverified" has the event that dates it. The note is written here
  // once for the same reason: rewriting it would overwrite the escalated marker and make the
  // escalation fire on every pass after the band - one stuck refund, an admin told every half hour.
  //
  // The note is an argument because one caller has a truer sentence than the default: a refund the
  // provider accepted whose recording failed is not a provider nobody could read, and telling a
  // person the second when the first is true sends them to ask a question already answered.
  const markUnverified = async (note?: string) => {
    const { event, data } = refundUnverifiedTransition(order.id, "pending-to-unverified", owedMinor, new Date(now));
    return recordOrderEventIn(db, event, {
      where: { id: order.id, AND: [refundableFrom('pending')] },
      data: note ? { ...data, refundNote: note } : data,
    });
  };

  // 3. The provider could not be asked. That is not a fact about the refund, and
  // treating it as one is what this answer exists to stop: an outage used to
  // count an attempt against the order and tell the buyer the refund could not be
  // confirmed. Nothing is counted and nobody is told; the next sweep asks again,
  // and the day-long hand-over above still takes the row if the outage outlasts it.
  if (answer === 'provider-unreadable') {
    deps.logger.warning?.(
      `[order-lifecycle] Order ${order.id} is Cancelled with a pending refund, but the payment provider could not be read; nothing was decided, no attempt was counted, and the next sweep asks again.`,
    );
    // The transition belongs here as much as it does to a send that comes back unreadable: a row
    // that keeps answering "unreadable" on the sweep's own read would otherwise stay `pending` for
    // ever, never enter the state the queue does not list, and never reach the band below - the
    // path skips the attempt claim, so its backoff never advances and nothing else writes for it.
    // The order is the assertion: the pass that writes the transition appends one event and tells
    // nobody (the escalation returns at once on a row that is not yet unverified), and the next
    // pass, reading the row as unverified, is the one that can tell a person.
    if (!alreadyUnverified) {
      const markedUnverified = await markUnverified();
      if (markedUnverified.count !== 1) return { state: 'skipped' };
    } else {
      // Row 4223, the arm the body's first sentence is about: the row the sweep marked on an earlier
      // pass and cannot read again. The transition above is skipped here by design, and the escalation
      // writes nothing until its band is reached, so this arm used to leave the row with zero writes -
      // no state move, no note, no attempt stamp, no admin message - while the sweep asked again every
      // pass. The stamp is the attempt: same field, same guard on the flag, and it carries no status,
      // no note and no counter, so it cannot spend a retry and cannot collide with the escalation's
      // own write, which is pinned to the note.
      const stamped = await db.orders.updateMany({
        where: { id: order.id, refundStatus: 'unverified' },
        data: { refundLastAttemptAt: new Date(now) },
      });
      if (!stamped || stamped.count !== 1) {
        // A miss means another writer moved the row off `unverified` between the read and this write,
        // so the stamp did not land and the row will be asked again with nothing recorded - which is
        // the state this arm exists to end. Every neighbouring write in this function checks and logs;
        // this one is not going to be the silent exception in the file that is about silence.
        deps.logger.warning?.(
          `[order-lifecycle] Order ${order.id}: the attempt stamp was not written because the order is no longer refundStatus "unverified"; another writer moved it first, and the next sweep asks again with nothing recorded.`,
        );
      }
    }
    await escalateUnreadableRefund();
    return { state: 'pending' };
  }

  // 4. The provider's own record could not be read, and asking again will not
  // change that: no refund was sent, the money is owed, and no sweep will send it.
  // Counted as an attempt so the day-long hand-over above does not need to wait out
  // an outage that is not an outage, and said as a person's job on the first look
  // instead of after a day of retries that cannot work.
  if (answer === 'provider-unreadable-permanent') {
    // The same answer the cancel door gives, in the pass it gets it (`cancelOrder` in `orders.ts`):
    // its own comment on the unreadable answer says the buyer must not be told the money will be sent
    // back, because it may already have gone. The unreadable answer IS the fact, so the status, the
    // stamp and the note are written where the queue reads them rather than left as a status no listed
    // route shows. The cap is not written here and that is deliberate: the door prices one from the
    // cancel's own arithmetic, and this pass has no new figure to add, so the row keeps whatever cap it
    // carried. This branch
    // used to claim an attempt, log, tell the buyer the refund was still being confirmed, and write
    // nothing - so the row stayed `pending`, which `REFUND_QUEUE_LISTED_STATUSES` does not carry, and
    // the `attempts > 0` return made every later pass silent before the provider was even asked. Its own
    // comment promised a person "on the first look instead of after a day of retries"; the write below is
    // that promise, and the attempt claim it replaces was why the promise was false.
    //
    // No attempt is counted, because nothing is being retried: the conditional write is the claim, so
    // two runners cannot both act on the row, and a row whose write loses the race stays `pending` and is
    // picked up by the next pass rather than being spent.
    // This arm's own sentence: the provider's record could not be read and nothing was sent, so the
    // send refusal's note above would claim a request this arm never made.
    const marked = await db.orders.updateMany({
      where: {
        id: order.id,
        // The figure is pinned to what this pass read, for the same reason as the day-old
        // hand-over and the nothing-to-refund arm: the status list beside it says which states
        // may move, not that the row still holds the figure this pass priced. A row whose
        // `refundedMinor` moved between the read and this write keeps its status and is looked
        // at again on the next pass with a fresh read, rather than being marked `manual` from a
        // stale figure.
        AND: [refundableFrom('pending', 'unverified'), sameNumberAsRead('refundedMinor', order.refundedMinor)],
      },
      data: {
        refundStatus: 'manual',
        // The stamp this row earns, written with the state it explains: every reader pairs the two
        // (`providerRefusedRefund`), so the buyer's sentence and the operator's line can name the refusal
        // instead of the generic hand-over words.
        refundProviderRefusedAt: new Date(now),
        // A refused CHECK, and the column says so: nothing was sent, and a reader that needs to know
        // which refusal this is cannot learn it from a stamp both refusals write.
        refundRefusalKind: 'refused_check',
        refundNote: PROVIDER_UNREADABLE_REFUND_NOTE,
      },
    });
    if (marked.count !== 1) return { state: 'skipped' };
    deps.logger.error(
      `[order-lifecycle] Order ${order.id} is Cancelled with a pending refund whose provider record could not be read (a permanent failure, not an outage); nothing was sent, nothing is retried, and a person has to send it.`,
    );
    // Its own state, not the refusal's: the provider answered nothing about a refund, because no
    // refund was sent - what failed was this pass's read of their record. The refusal sentence says
    // "the provider refused our request", which on this arm attributes a refusal to a request that
    // was never made, to a buyer who is waiting for money.
    await notifyBuyer('manual_unchecked');
    return { state: 'manual' };
  }

  // 4. The provider answered, and the answer is not this order's to act on: a
  // partial refund of its share, live refunds that cannot be attributed to it,
  // or no card provider at all. Issuing anything here is how a buyer got paid
  // twice, so the order waits for a person. The buyer is told once, on the first
  // look, instead of being left in silence.
  if (answer === 'partial' || answer === 'unattributable' || answer === 'no-provider') {
    if (attempts > 0 || !(await claimAttempt())) return { state: 'pending' };
    deps.logger.error(
      `[order-lifecycle] Order ${order.id} is Cancelled with a pending refund the provider's answer cannot settle (${answer}); nothing is retried, a person settles it if it is not clear within 24h.`,
    );
    await notifyBuyer('pending');
    return { state: 'pending' };
  }

  // 5. The provider definitely has no refund for this order: retry it, spaced
  // out. The provider call keeps its own idempotency key, so a retry can only
  // return the same refund.
  if (answer !== 'not-issued') {
    // Unreachable while every answer above is classified, and a compile error the
    // day one is added: an answer nobody handled must never fall through to a
    // refund attempt.
    const unhandled: never = answer;
    deps.logger.error(
      `[order-lifecycle] Order ${order.id}: unhandled refund answer ${String(unhandled)}; nothing was written and no refund was issued.`,
    );
    return { state: 'pending' };
  }
  // An unverified row is asked on every pass. The backoff exists so a provider that
  // keeps failing is not hammered, and an attempt counter exists so a person is
  // handed a row that has been tried. Neither applies to a question nobody managed
  // to ask: counting it would spend the row's attempts on outages and stop asking
  // after four passes, which is the opposite of "we will try again". The clock an
  // unverified row runs on is its patience, above, and that escalates rather than
  // stops.
  const backoff = REFUND_RETRY_BACKOFF_MS[attempts];
  const lastLook = Math.max(order.refundLastAttemptAt?.getTime() ?? 0, order.updatedAt.getTime());
  if (!alreadyUnverified) {
    if (backoff === undefined || now - lastLook < backoff) return { state: 'pending' };
    if (!(await claimAttempt())) return { state: 'skipped' };
  }


  // The queue keeps the order until someone records a price. The order total is not that price.
  if (owedMinor === null) {
    // Why this row is in the queue, in this arm's own words. It is kept when the row arrived with a
    // refusal, because both facts are true and the refusal is the one that says asking again cannot
    // help; the queue shows one line, so the refusal goes first.
    const unpricedNote =
      'This order is owed a refund but no amount was ever recorded on it, so nothing was sent: the order total is not the figure owed. Leave it in the refund queue until an amount is recorded.';
    const markedUnpriced = await db.orders.updateMany({
      where: {
        id: order.id,
        // The figure is pinned to what this pass read, for the same reason as the day-old
        // hand-over and the nothing-to-refund arm: the status list beside it says which states
        // may move, not that the row still holds the figure this pass priced. A row whose
        // `refundedMinor` moved between the read and this write keeps its status and is looked
        // at again on the next pass with a fresh read, rather than being marked `manual` from a
        // stale figure.
        AND: [refundableFrom('pending', 'unverified'), sameNumberAsRead('refundedMinor', order.refundedMinor)],
      },
      data: {
        refundStatus: 'manual',
        // The stamp this row arrived with, carried rather than cleared. This arm refused nothing, and
        // writing null here was a claim about the row's history the pass never read; with `manual`
        // beside it, the stamp is what the buyer's refusal sentence is derived from.
        refundProviderRefusedAt: refusalStamp,
        // And the kind it arrived with, carried for the same reason: the stamp is written by a refused
        // send and by a refused check alike, so a row that keeps its stamp and loses its kind reads as a
        // refused SEND - the check's sentence on this arm's note above would then be unreachable, and the
        // buyer told a request was refused that this pass never made. The other two hand-over arms in
        // this file carry it the same way; this one did not, which RS5 in
        // `scripts/check-refund-status-one-writer.js` found on its first run.
        refundRefusalKind: (order as any).refundRefusalKind ?? null,
        refundNote: refusalStamp
          ? 'The payment provider refused this refund permanently, and the order records no figure a refund can be priced from, so nothing was sent: record the amount before it is settled.'
          : unpricedNote,
      },
    });
    // A row another writer moved off "pending" between the read and this write is theirs now; this
    // run reports the skip rather than claiming it queued anything.
    if (markedUnpriced.count !== 1) return { state: 'skipped' };
    return { state: 'manual' };
  }

  try {
    const result = await deps.processRefund(
      {
        id: order.id,
        paymentMethod: order.paymentMethod,
        paymentIntentId: order.paymentIntentId,
        total: order.total,
      },
      {
        // The figure to send, which is what this row still owes and not what it cost.
        // Without it the send is priced by the order's total, so an order queued with a cap
        // below its total - cancelled after part of the money had already gone back - asks
        // the provider for the whole total and pays the buyer more than the order owes.
        amountMinor: owedMinor,
        // The promise this send belongs to, from the same pair the `refund_committed` event below
        // discriminates on (`pending-request:<owed>:<settled>`). Without it the send fell back to a
        // key naming the order, so a second promise on one order - a partial settled and the rest
        // re-queued - was the same request to the provider as the first: the provider answered with
        // the first refund, this pass read success carrying its id, and the new amount never left.
        // The figure in the key is the figure in the body: `owedMinor`, which is the cap less what has
        // settled since the base. Keying on the cap instead described an amount this send does not
        // move on every capped row with money already settled.
        idempotencyKey: refundPromiseKey(order.id, order.paymentIntentId, owedMinor, order.refundSettledMinor),
        // This function asked refundAlreadyIssued above and answered "not-issued" to get
        // here, so the send must not list the same intent a second time. In the options,
        // where the real send reads it: in the order it was read as nothing and every
        // retry listed the intent twice in one pass.
        providerChecked: true,
      },
    );
    // The figure this row would move could not be priced. That is not a provider answer and not a
    // decision about the order: nothing was sent, so no status is written and the row keeps the one
    // it had. Falling through to the arm below recorded it as "the provider has nothing to refund"
    // and handed the row to a person - work created by a refusal rather than by money.
    //
    // The row is not left to loop in silence. The figure is a property of the row, so a row that can
    // be priced at all is priced now and a row that cannot will not be priced on the next pass
    // either. What bounds it depends on which row it is, and both paths end with a person:
    //
    // - a pending row spent an attempt to get here, so the backoff table runs out after four passes
    //   and the day-old hand-over above then flips the row to "manual" with a notice - and writes no
    //   cap, because there is no figure to write;
    // - an unverified row skips the attempt claim, so nothing would ever advance it. That is why the
    //   escalation runs here too: the same clock that hands an unread refund to a person, on the
    //   same terms, whether the unread answer came from the provider or from a figure nobody could
    //   price.
    if (result.refusedAmount) {
      deps.logger.error(
        `[order-lifecycle] Order ${order.id} is Cancelled with a pending refund, but the figure it would move cannot be priced (${result.refusedAmount}); nothing was sent and no status was written. The row keeps its state, and either the day-old hand-over or the unread-refund escalation above hands it to a person.`,
      );
      await escalateUnreadableRefund();
      return { state: 'pending' };
    }

    // The provider took the refund but has not settled it. That is not a
    // failure and not a person's job: the status stays "pending" so the next
    // sweep looks again, and refundAlreadyIssued sees the live refund at the
    // provider. Writing "manual" here stopped the job watching a refund that
    // was already on its way and told the buyer a person had taken it over.
    if (result.pending) {
      deps.logger.info(
        `[order-lifecycle] Retried the refund for order ${order.id}: accepted by the provider, still pending.`,
      );
      // The second moment the fold's `refund_committed` is written, and the one that covers a row
      // that never came through a case: a cancellation queues a refund as "pending" in the same
      // write that ends the order, so the log's last money fact was the cancellation and every
      // reader folding it said the order was still simply paid. The provider has now taken the
      // refund and not paid it out, which is the window itself.
      //
      // The key is the commitment, not the attempt: the cap the refund was queued with and the
      // base it is measured from do not move while it sits in the window, so a sweep that asks
      // again and is told "still pending" appends nothing, and a re-queued refund after a
      // settlement carries a different pair and is a different promise. A key off the clock or
      // the attempt count would append one event per sweep.
      await recordOrderEventIn(
        db,
        {
          orderId: order.id,
          kind: 'refund_committed',
          actorType: 'system',
          // The same pair the send's key names, without the order: this row is already one order's,
          // so the scope is implicit here and would be noise in the discriminator. The two sides
          // read the same figures, with one deliberate difference on a row with no cap - the event
          // records what the row held (`refundOwedMinor ?? 0`) and the send names the figure it
          // moves (`refundOwedMinor ?? owedMinor`), so on such a row the event cannot tell two
          // promises apart that differ only in the remainder while the provider can. Smaller than
          // the hole this row is about, and named rather than left to be discovered.
          discriminator: `pending-request:${Math.max(0, Math.round(Number(order.refundOwedMinor ?? 0)))}:${Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)))}`,
          at: new Date(now),
          data: { amountMinor: owedMinor },
        },
        { where: { id: order.id }, data: {} },
      ).catch((logError: unknown) => {
        // This append is the last write in the arm and nothing after it depends on it, so a throw
        // here does not leave a half-written state - what it does is reach the catch at the end of
        // this `try`, which reports the retry as failed and writes a note saying the last attempt
        // failed. Both of those sentences were written for a provider answer, and on this path the
        // provider has already accepted the refund: a reader cannot tell which write failed, and
        // the note says the attempt failed when the attempt succeeded. So the failure is named
        // where it happened, and the name below lets that catch write a note that does not deny its
        // own second clause.
        //
        // What the throw buys is that sentence and that note, and nothing else. It does not buy a
        // retry: the arm's own `return { state: "pending" }` is what keeps the row pending, and the
        // next sweep stops at `refundAlreadyIssued` answering `issued` before it sends anything, so
        // this event is not appended on a later pass either. A swallow would leave the row with no
        // note at all; neither shape records the event again, which is a hole in the order log and
        // not a sentence problem, and it is its own row.
        const recordingFailed = new Error(
          `the refund_committed event for the pending request could not be appended, so the log does not record that the provider accepted this refund (the refund itself was accepted and the row stays "pending"): ${
            (logError as Error)?.message ?? String(logError)
          }`,
          { cause: logError },
        );
        // The catch below writes one note for every failure on this path, and its opening clause
        // says the attempt failed - which is true of a provider that threw and false here, where the
        // provider accepted and only the record of it did not land. The name is how the catch tells
        // the two apart; without it the note would deny, in its first clause, what its second says.
        recordingFailed.name = 'RefundRecordingError';
        throw recordingFailed;
      });
      return { state: 'pending' };
    }

    if (result.refunded) {
      // What moved is what this pass asked the provider to send - `owedMinor`, the same figure the
      // send above uses - and not the order's remainder. `total - refundSettledMinor` answers "how
      // much of the order the marker has not counted yet", a different quantity: on a row whose cap
      // sits below that remainder it states money nobody was asked for. A row with a 50.00 cap and
      // nothing settled was sent 50.00 and, priced that way, recorded 300.00 as moved, and the
      // record then said the whole order had come back. The marker is the money that moved:
      // `owedAgainstRecordedCapMinor` subtracts settled-minus-base as what went back,
      // the no-cap arm uses the recorded commitment less settled, and the event's `full`
      // is the marker against the total. So it is cumulative across passes, and each pass adds what
      // that pass moved. One expression, read by the marker write and by the settlement the event is
      // written from, so the two cannot drift apart.
      const committedMinor = price.kind === "commitment" ? price.committedMinor : orderTotalMinor(order.total);
      const recorded = await recordSettledRefund(db, order.id, {
        // The order records how much of it was refunded, the same field a case
        // decision caps itself at. A settled refund that leaves it out would let
        // a later decision pay the order's whole total again.
        refundStatus: 'refunded',
        refundedMinor: committedMinor,
        refundOwedMinor: null,
        refundSettledBaseMinor: 0,
        refundNote: null,
        // The marker goes with the status. The provider answered for the amount this pass asked it
        // to send - the cap, not the order's total - and that figure is the money the marker
        // counts, which is the proof backfill-refund-settled.js demands and the only place it
        // exists; without it the row records the outcome and not the money, and the hand payout is
        // priced from the marker (caseHandRefundPrice), so the decision would be paid again over a
        // refund that had already gone back.
        //
        // The base is 0 here and not null, and this is the one write that departs from
        // "a cleared cap clears its base with it". To caseHandRefundPrice a null base does
        // not mean zero: it means the row was written before the column existed, and the
        // whole marker is then read as money that settled before the decision. On a row this
        // write has just settled that prices the entire decision as still owed, which is the
        // double pay the marker was added to prevent - measured on the same row, base null
        // answers owed 30000 and base 0 answers covered 30000. 0 is what is true of this write for
        // the rows that reach it: the money arrived in this write, after any decision on the row,
        // and a row that arrives with a base already set had it written by the same writer that set
        // the cap it is measured from (`cancelOrder` in `order-cancel.ts`, `settlePendingRefund` in
        // this file, and the refund recorder in `orders.ts`) - and the cap this write clears goes in
        // the same data, so nothing is left for a baseline to be a baseline of. A base and a live cap never coexist: every writer that
        // sets a cap sets the base beside it, and every other clear sets both to null.
      }, order.paymentIntentId ?? null, result.refundId ? [result.refundId] : [], { amountMovedMinor: owedMinor, at: new Date(now) }, order.refundedMinor, {
        // The marker is NOT built here, and its form is the delta: what this pass moved is the
        // figure the provider was asked for, and the row it is added to may have moved since
        // the sweep loaded it. Built here, the arm (increment on a row that has one, absolute on
        // a row that has none) was decided from the loaded row: a row whose marker was absent at
        // the load and has since settled took the absolute arm and had the newer figure replaced
        // by this pass's delta - money that had settled, un-counted, on the column a hand payout
        // is priced from. The writer decides the arm from the read its own transaction takes.
        //
        // "pending" is what this write finds, not what the row said when it was read:
        // recordSettledRefund matches only a row whose status is still "pending", so a row that
        // moved in the gap matches nothing and writes nothing. Taking this from the loaded row
        // would let a stale read decide what the write means.
        amountMovedMinor: owedMinor,
        statusBefore: 'pending',
      });
      // The money moved at the provider; whether this run is the one that records
      // it is a separate question, and this write is the answer to it. Another
      // writer moved the order off "pending" between the read and this write, so
      // nothing here wrote refundedMinor - and a later decision could still pay
      // the order's whole total again. Telling the buyer "refunded" then
      // describes a record that does not exist, and the next sweep will not look
      // again because the row is no longer pending. Whoever moved it owns the
      // order now, so this run reports a skip and says so instead of claiming a
      // refund it did not record.
      if (recorded.count !== 1) {
        deps.logger.error(
          `[order-lifecycle] The refund for order ${order.id} was issued at the provider, but the order was no longer "pending" when the refund was recorded, so refundedMinor was not written and the buyer was not told. The row that moved it owns it now; check that it records this refund before a case decides one.`,
        );
        return { state: 'skipped' };
      }
      deps.logger.info(`[order-lifecycle] Retried the refund for order ${order.id}: issued.`);
      await notifyBuyer('refunded');
      return { state: 'refunded' };
    }

    // The provider could not be read. That is not the same answer as "the provider
    // refused", and it must not be recorded as one: nothing was asked and nothing
    // was answered, so the money may already be back, and "settle it by hand" on a
    // payment that may already be refunded pays the buyer twice. It gets its own
    // state, and the sweep selects that state so the question is asked again.
    if (result.manualReason === 'provider-unreadable') {
      // A row that has been unread for longer than its amount is worth waiting for gets a person
      // told once. The state does not move: "manual" is the hand settlement marker, and settling by
      // hand on a payment the provider may already have refunded is the double pay this state exists
      // to prevent. The escalation itself is shared with the refusal path, so the two cannot
      // disagree about whether anyone is told.
      if (!alreadyUnverified) {
        const markedUnverified = await markUnverified();
        if (markedUnverified.count !== 1) return { state: 'skipped' };
      }
      await escalateUnreadableRefund();
      deps.logger.error(
        `[order-lifecycle] Order ${order.id}: the payment provider could not be read, so its refund is marked "unverified" and will be asked again on the next sweep.`,
      );
      return { state: 'pending' };
    }

    // Nothing to refund at the provider (no payment intent on record): a person
    // settles it, and the buyer is not told a refund is coming.
    // What this branch may claim is narrower than it used to write. `processRefund`
    // answers "nothing to refund" for three different reasons - Paymob has no refund
    // implementation, a Stripe order carries no paymentIntentId, and the provider holds
    // no refund for it - and not one of them establishes that the buyer was never
    // charged. So a card order keeps its status and its person, and stops carrying a
    // commitment the answer cannot back: `refundedMinor` at the full total told every
    // later reader the whole order had been refunded when nothing had moved, and
    // `refundOwedMinor` told the queue the buyer was owed money that may never have
    // been taken. Both are left untouched rather than written null, because this branch
    // is not the only writer: a row that already carries a hand-recorded or settled
    // partial has money that really went back, and `refundedMinor` is the cap the next
    // decision reads - clearing it would let a later decision pay the order's whole total
    // on top of a refund the buyer already has. Cash is different and stays as it was:
    // that money was collected at the door, so it is certainly owed.
    // The figure this arm commits, named once for the same reason as the day-old arm's: the writer
    // below is chosen by it, so the append cannot land on an arm that wrote no figure and cannot be
    // missing from the arm that did.
    const manualFigureMinor =
      cash && price.kind === "cap" && Number.isFinite(orderTotalMinor(order.total))
        ? orderTotalMinor(order.total)
        : null;
    // The movement, for the same reason as the day-old arm: the column is set, the log is summed.
    const manualBeforeMinor = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
    const manualMovementMinor =
      manualFigureMinor === null ? 0 : Math.max(0, manualFigureMinor - manualBeforeMinor);
    // WHAT THIS PASS SAW, not only what the row arrived with. The harmless sentence below says the
    // provider had nothing to refund, and that is true only when nobody refused: this arm is where
    // every answer it does not special-case lands, and two of those answers are refusals - a check
    // the provider will not let be read, which arrives as a result rather than a throw, and a row
    // that arrived carrying a refusal kind with no stamp, which is the shape the cancel door writes.
    // Asked once, here, so the note, the log, the admin message and its title cannot disagree about
    // which fact happened.
    const refusalHere =
      Boolean(refusalStamp) ||
      Boolean(refundRefusalKindOf(order as any)) ||
      result.manualReason === "provider-unreadable-permanent" ||
      result.manualReason === "provider-partial" ||
      result.manualReason === "provider-unattributable" ||
      result.manualReason === "provider-refused-send";
    // The provider's answer leads, and "did not send a refund" replaces "has nothing to refund":
    // the first is a fact about what happened, the second a claim about what was owed that this
    // arm's own answer may contradict. What survives from the old sentence is the honest clause -
    // that the answer does not establish the buyer was ever charged.
    const manualNothingToRefundNote = cash
      ? 'The money for this order was collected in cash, so no payment provider will refund it; a person has to hand it back and record it.'
      : `The payment provider did not send a refund for this order: ${result.message} That answer does not establish that the buyer was ever charged, so nothing is recorded as refunded or owed until a person checks.`;
    // The write and the log entry that says what the write says, in one commit. The claim is
    // written as a literal at the call: the refund-status census reads the data object it is
    // handed, and a claim built in a const and passed by name is a write that census cannot see.
    const markedManual = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      const written = await tx.orders.updateMany({
        // Pinned for the same reason as the day-old arm: the movement is measured from this read,
        // so the write must refuse if the column moved since.
        where: {
          id: order.id,
          AND: [refundableFrom('pending', 'unverified'), sameNumberAsRead('refundedMinor', order.refundedMinor)],
        },
        data: {
          refundStatus: 'manual',
          // The stamp the row arrived with, carried rather than cleared: a cash hand-back or a
          // nothing-to-refund answer is not a refusal this arm made, and nulling the column was a
          // claim about the row's history the pass never read. With `manual` beside it, the stamp is
          // what the buyer's refusal sentence is derived from.
          refundProviderRefusedAt: refusalStamp,
          // A CARRY, NOT A DECISION. This arm refused nothing, so it must not decide what the row's
          // refusal was - it carries the kind the row arrived with. Gating it on the stamp was a claim
          // this arm never read: a refused CHECK writes the kind and no stamp by design, so the gate
          // dropped exactly the rows whose kind was the only record of the refusal.
          refundRefusalKind: (order as any).refundRefusalKind ?? null,
          // The figure, when the total prices one. A commitment already on the row is NOT preserved
          // here, and that is the code's intent rather than an oversight: a cash order with nothing
          // to refund at the provider owes the whole total at the door, so a smaller commitment is
          // raised to it. What is withheld is only the figure on a row whose total cannot price one -
          // an unpriceable total would store NaN in the column a later decision reads as money. The
          // status and the note below still land, so the row moves and a person is told to hand the
          // cash back; what is withheld is the cap, not the decision.
          ...(manualFigureMinor !== null ? { refundedMinor: manualFigureMinor } : {}),
          ...(cash
            ? {
                // Priced by this sweep from the row, not chosen by a person.
                refundOwedMinor: owedMinor,
                refundOwedSource: "cap",
                refundSettledBaseMinor: Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0))),
              }
            : {}),
          refundNote: refusalHere ? PROVIDER_REFUSED_REFUND_NOTE : manualNothingToRefundNote,
        },
      });
      if (written.count !== 1) return written;
      // The append is on the arm that wrote the figure, chosen by the same value the column
      // is written from: an arm that wrote none appends nothing, and this one cannot skip it.
      if (manualFigureMinor !== null) {
        await recordOrderEventOnly(tx, {
          orderId: order.id,
          kind: 'refund_committed',
          actorType: 'system',
          discriminator: 'manual-nothing-to-refund-cap',
          position: 'rowVersion',
          at: new Date(now),
          data: { amountMinor: manualMovementMinor },
        }).catch((logError: unknown) => {
          // The event is the last write in this transaction, so its failure is what rolls the arm's
          // figure back - and the catch below reports the retry, which is true and does not say which
          // write failed. A person reading "Retry of the refund ... failed" cannot tell a log write
          // that failed from a provider that refused, so the failure is named where it happened and
          // the cause is chained rather than flattened into the sentence.
          throw new Error(
            `the refund_committed event could not be appended, so the retry's write was rolled back: ${
              (logError as Error)?.message ?? String(logError)
            }`,
            { cause: logError },
          );
        });
      }
      return written;
    });
    // The same guard the day-old branch uses: another writer may have moved the
    // order off "pending" in the window since it was read, and then this branch
    // has not decided anything - so it must not notify about a decision it did
    // not make.
    if (markedManual.count !== 1) return { state: 'skipped' };

    deps.logger.error(
      `[order-lifecycle] Order ${order.id} ${
        refusalHere
          ? `was refused a refund by the payment provider (${result.message})`
          : `had no refund sent at the provider (${result.message})`
      }; marked refundStatus "manual"${
        cash ? ' with the amount recorded as owed' : ' with whatever amounts it already carried left untouched'
      }.`,
    );
    await notifyAdminRefundNeedsManual(
      cash
        ? `Order ${order.id} was cancelled and its money was collected in cash, so there is nothing for the payment provider to refund. A person has to hand the cash back to the buyer and record it.`
        : refusalHere
          ? `Order ${order.id} was cancelled and the payment provider refused the refund: ${result.message} Check the provider's dashboard before settling anything: the order records no refund and nothing as owed.`
          : `Order ${order.id} was cancelled and the payment provider did not send a refund: ${result.message} That answer does not establish that the buyer was charged, so check before settling anything: the order records no refund and nothing as owed.`,
      // "Check before settling" is not "settle this", and the title says which it is.
      refusalHere
        ? 'Cancelled order: the provider refused the refund - check before settling'
        : 'Cancelled order: no refund was sent - check before settling',
    );
    // A card order gets no buyer message here. The manual promise ("you will still be
    // refunded") commits the platform to money this branch cannot show is owed, and the
    // alternative sentence - that nothing was paid online - claims the opposite just as
    // firmly on an answer that says neither. Cash keeps its promise, because there the
    // money was certainly collected.
    if (cash) await notifyBuyer('manual');
    return { state: 'manual' };
  } catch (error) {
    deps.logger.error(`[order-lifecycle] Retry of the refund for order ${order.id} failed: ${error}`);
    // A throw is not one fact, and this catch treated every throw as the same one: it wrote a note
    // saying the attempt failed and returned "pending", so a refund the provider answered and
    // refused sat in the retry queue for a question that cannot change, and a refund whose answer
    // was lost - the money may have moved with it - sat there reading exactly the same. The closes
    // have asked the marker since #2741 (`orders.ts:1418`, `:1794`, `shared.ts:469`); this is the
    // same question on the arm that retries.
    if (hasProviderRefundRefusal(error)) {
      // The provider answered and said it will not send this refund. Nothing moved, a retry cannot
      // change it, and the row is a hand refund a person sends another way - the state the closes
      // write for the same event (`orders.ts:6699-6708`, `:9891-9892`), with the stamp that says
      // which answer it was. Pinned to `pending`, so a row another writer moved keeps its state.
      try {
        const marked = await db.orders.updateMany({
          where: { id: order.id, refundStatus: 'pending' },
          data: {
            refundStatus: 'manual',
            refundProviderRefusedAt: new Date(now),
            // The send was made and refused, the only refusal this arm records.
            refundRefusalKind: 'refused_send',
            refundNote: PROVIDER_REFUSED_REFUND_NOTE,
          },
        });
        if (marked.count !== 1) {
          deps.logger.warning?.(
            `[order-lifecycle] Order ${order.id}: the provider refused this refund, but the order is no longer refundStatus "pending"; another writer moved it first.`,
          );
        } else {
          deps.logger.error(
            `[order-lifecycle] Order ${order.id}: the payment provider refused the refund, so it is marked refundStatus "manual" and a person has to send it.`,
          );
          // The refusal is the fact the buyer has to read: the plain hand-over promise ("we will
          // arrange the refund with you") is the sentence this arm must not send, because the
          // provider has already said it will not send it.
          await notifyBuyer('manual_refused');
          return { state: 'manual' };
        }
      } catch (markError) {
        deps.logger.error(
          `[order-lifecycle] Order ${order.id}: the provider refused this refund and the manual hand-over could not be written (${markError}); the retry is still counted and the order stays pending.`,
        );
      }
      return { state: 'pending' };
    }
    // No answer came back: a timeout, a dropped connection, a provider 500. The money may have moved
    // with the reply, so the row must stop reading "pending" - the state that says a retry is what it
    // is waiting for - and say instead that nobody can read the provider. It stays in the sweep
    // (`pendingRefundSweepWhere` selects `unverified` too) and picks up the unverified clock, which
    // escalates it to a person without letting anyone settle it by hand.
    //
    // One throw is not an unreadable provider: `RefundRecordingError` means the provider ACCEPTED the
    // refund and recording it failed, so the money moved. The row still may not be settled by hand
    // until somebody reads the provider, but the note has to say which of the two happened.
    const recordingFailed = (error as any)?.name === 'RefundRecordingError';
    const note = recordingFailed
      ? `The refund was accepted, but recording it failed: ${String((error as any)?.message ?? error)}`
      : undefined;
    try {
      const marked = await markUnverified(note);
      if (!marked || marked.count !== 1) {
        // Row 4223, second arm. `claimAttempt()` is skipped for a row that is already unverified, so an
        // unverified row reaches this catch with its send thrown and nothing else writing: the mark's
        // where is pinned to `pending` and cannot match it. That row is the one the sweep asks every
        // pass, so the attempt is stamped where the row actually is, guarded on the flag, with no state,
        // no note and no counter - the counter is what spends a retry, and a send that threw is a
        // question the provider did not answer.
        const stamped = await db.orders.updateMany({
          where: { id: order.id, refundStatus: 'unverified' },
          data: { refundLastAttemptAt: new Date(now) },
        });
        if (!stamped || stamped.count !== 1) {
          deps.logger.warning?.(
            `[order-lifecycle] Order ${order.id}: the attempt stamp was not written because the order is no longer refundStatus "unverified"; another writer moved it first, and the next sweep asks again with nothing recorded.`,
          );
        }
        // Only a row that was `pending` on the read can have lost a race for the mark. An unverified
        // row was never going to match it, and saying "another writer moved it first" about that row
        // would be a warning about the expected case on every pass.
        if (order.refundStatus !== 'unverified') {
          deps.logger.warning?.(
            `[order-lifecycle] Order ${order.id}: the unverified mark was not written because the order is no longer refundStatus "pending"; another writer moved it first.`,
          );
        }
      }
    } catch (markError) {
      // The transition commits through the log, so a log that is down leaves the row where it was.
      // The note still lands, because a person opening the queue has to know what happened even when
      // the state could not move - and it says which write failed rather than which answer came.
      deps.logger.error(
        `[order-lifecycle] Order ${order.id}: the refund could not be marked unverified (${markError}); the retry is still counted and the order stays pending.`,
      );
      try {
        const noted = await db.orders.updateMany({
          where: { id: order.id, refundStatus: 'pending' },
          data: {
            refundNote: note ?? `The last refund attempt failed: ${String((error as any)?.message ?? error)}`,
          },
        });
        if (noted.count !== 1) {
          deps.logger.warning?.(
            `[order-lifecycle] Order ${order.id}: the failed-refund note was not written because the order is no longer refundStatus "pending"; another writer moved it first.`,
          );
        }
      } catch (noteError) {
        deps.logger.error(
          `[order-lifecycle] Order ${order.id}: the failed-refund note could not be written (${noteError}); the retry is still counted and the order stays pending.`,
        );
      }
    }
    if (attempts === 0) {
      await notifyBuyer('pending');
    }
    return { state: 'pending' };
  }
};

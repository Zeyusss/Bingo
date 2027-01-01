// The cancellation itself, in one place, because two routes now cancel an order.
//
// The cancel route has done these things in one transaction since it was written: claim the order on
// its status (and on the delivery step and the absence of a refund), set status Cancelled, put the
// stock and totalSales back, and give the coupon use back - and, for a paid order, leave the refund
// columns its own refund call will settle. It no longer writes deliveryStatus: the ending is the
// log's own fact (`wasCancelled`) and that column keeps the parcel's last real step, which is what
// let it say where the parcel got to at all.
//
// The expiry decision cancels orders too (row 1139), and a decision that wrote only `status:
// "Cancelled"` would be a smaller cancellation than the one this platform performs: the units never
// returned, the delivery list still showed the order, and the buyer's one-time code stayed spent.
// None of it would have shown in a money report. So the body lives here and both callers run it.
//
// The two differences are stated rather than forked. `guard` is what the claim depends on beyond the
// id and the status: the route matches the delivery step and the absence of a refund, the decision
// matches the stamp. `extraData` is spread into the same write last, which is how the decision puts
// the already-recorded refund on the order instead of the route's pending one.
import { unset } from "@packages/libs/mongo/unset";
import { standingDecisionRefusal } from "./order-cancel-decision";
import { createLogger } from "@packages/libs/logs/structured-logger";
import type { OrderEventActor } from "@packages/utils/order-state";
import { recordOrderEvent } from "./order-events";
import {
  CHARGEBACK_LOSS_NO_REFUND_NOTE,
  chargebackLossAbsentWhere,
  chargebackLossRecorded,
  chargebackLossRecordedWhere,
} from "@packages/utils/reconciliation-chargeback";
import { noCaseHoldsTheMoney } from "./case-rules";
import { refundStateAllowsCancelWhere } from "@packages/utils/cancel-refusal";
import { isCashOnDelivery as isCashOnDeliveryOrder } from "./payment-method";
import { orderTotalMinor, sameNumberAsRead } from "./order-refund-record";
import { refundCloseWrite } from "./refund-close-write";
import { giveBackCouponUse } from "./coupon-claim";
import type { Prisma } from "@prisma/client";

const logger = createLogger("order-service");

export type CancelableOrder = {
  id: string;
  status: string;
  deliveryStatus?: string | null;
  couponCode?: string | null;
  userId?: string | null;
  total?: number | null;
  refundedMinor?: number | null;
  // The marker the queued cap is measured from, required and nullable rather than
  // optional: the arms below pin it, and an optional field would let a caller hand over
  // an object built from a select that drops the column - the pin would then ask for an
  // absent column and refuse every paid cancellation, with nothing to catch it at
  // compile time. Required makes that a type error instead.
  refundSettledMinor: number | null;
  paymentMethod?: string | null;
  // Pinned by the claim's refund-state arm, so a fixture may carry it and the object
  // handed to this function has to be allowed to name it.
  refundStatus?: string | null;
  // The loss the close records. Read by the claim because the shape it writes depends on it:
  // a lost payment owes nothing, so the claim must not queue a refund on it.
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  /**
   * The order's position in its own event log, read with the row.
   *
   * The claim's key names the transition, and a transition is only a fact at a
   * position: the same status can be cancelled, reverted and cancelled again, and a
   * key without the position makes the second cancellation look like a retry of the
   * first and drops it. See `positionedDiscriminator` in order-events.ts for why the
   * value is checked rather than trusted.
   */
  stateVersion?: number | null;
};

/**
 * The arms every cancellation carries, whichever door it comes through.
 *
 * Exported because the doors that do not go through cancelOrderClaim - the webhook
 * that closes a session whose payment intent was cancelled - must ask the same four
 * questions in the same words. A second copy of them is a second answer.
 *
 * The four: the row has not moved to another delivery step since it was read, no refund that
 * could still move money (or already did) is recorded on it, the chargeback-loss shape is the
 * one the caller
 * read, and no case holds its money. The third matters because a loss landing between
 * the read and the write makes the row a different row, and the shape the write
 * produces was decided from the one that was read. The fourth matters for the same
 * reason one step further out: a case opening between the read and the write takes the
 * money into a refund of its own, under a key this one does not share.
 *
 * The case arm is here, in the shared list, rather than in the extra guard of whichever
 * caller noticed it (row 1470). Every door had the same hole: the cancel route and the
 * admin route read the hold before they claimed but the claim never asked it again, the
 * expiry decision passes only the reconciliation stamp, and the webhook door asks these
 * arms and nothing else. The read is a courtesy to the person who clicked; this is the
 * guard.
 */
export const cancelSafetyArms = (order: {
  deliveryStatus?: string | null;
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
}): Record<string, any>[] => [
  order.deliveryStatus ? { deliveryStatus: order.deliveryStatus } : unset("deliveryStatus"),
  // No refund that could still move money, and none that already did. The arm used to be
  // `unset("refundStatus")`, which matches null and absent only, so a row whose last attempt
  // the provider refused (`failed`) was refused a cancellation for ever - and that state is the
  // record of an attempt that produced no money (row 1462). `refundStateAllowsCancelWhere` is
  // the same rule the route's read applies, so the door and the write cannot disagree about
  // which states may be overwritten by the "pending" this claim writes.
  refundStateAllowsCancelWhere(),
  chargebackLossRecorded(order) ? chargebackLossRecordedWhere() : chargebackLossAbsentWhere(),
  // A nested AND rather than the two clauses spread in: noCaseHoldsTheMoney is the one
  // definition of the question, and it is what every unattended close already carries.
  noCaseHoldsTheMoney(),
];

/**
 * The arms a cancellation carries when its write prices a refund.
 *
 * The cap it queues (`refundOwedMinor`) is the order total minus what the row has already
 * refunded, and the base it records (`refundSettledBaseMinor`) is the settled marker that
 * cap is measured from. Both are computed from the caller's row, and the arms above do not
 * cover either figure: they pin the status, the delivery step, the absence of a refund, the
 * chargeback-loss shape and any case holding the money, none of which moves when money is
 * recorded. So a settlement landing between the caller's read and this write left the
 * cancellation queueing a cap priced from a figure the row had already moved past - the
 * buyer told more is owed than is, and the base written back to what it was before the
 * settlement - which is the same defect the refund-record write carries arms for.
 *
 * Only the arm that prices a refund carries them. A lost payment's write records nulls and
 * reads neither figure, and an order that was never paid gets no refund columns at all;
 * pinning there would refuse a claim over a figure the write does not use.
 *
 * Exported, and pure, so its shape can be asserted without a database: a clause written
 * inline at the call can only be tested through a fake that is told what to answer, and a
 * fake that cannot say no is how an arm that binds nothing stays green.
 */
/**
 * Whether this cancellation's write prices a refund at all: a paid order with no loss
 * recorded on it. One definition, because two places ask it - the arms above, which pin
 * the figures, and the data spread below, which computes them - and a predicate written
 * twice is a pair that unpairs silently: edit one side and both still look right alone,
 * while the write prices figures its where no longer pins.
 */
const pricesARefund = (order: {
  status: string;
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
}): boolean => order.status === "Paid" && !chargebackLossRecorded(order);

export const cancelRefundPriceArms = (order: {
  status: string;
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
}): Record<string, any>[] =>
  pricesARefund(order)
    ? [
        sameNumberAsRead("refundedMinor", order.refundedMinor),
        sameNumberAsRead("refundSettledMinor", order.refundSettledMinor),
      ]
    : [];

/**
 * The cap and the base a cancellation queues, computed once.
 *
 * Two writes need the same two figures: the claim, which writes them, and the undo's
 * release arms, which pin them so the undo can only take back the cap this request
 * queued. A second copy of the arithmetic is how the two drift apart - and the pin
 * would then refuse its own claim, or worse, match a figure somebody else wrote.
 */
export const refundCapThisCancelQueues = (order: {
  total?: number | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
  /**
   * The row's own refund status, when the caller read one. It decides whether an unsettled
   * commitment still has something that will pay it, which is what makes a commitment count
   * against this cap - see the basis below.
   *
   * Absent means "not told", not "none": a caller that does not read the column keeps the
   * commitment as its basis, so a site this cut does not touch prices exactly as it did.
   */
  refundStatus?: string | null;
}): { owedMinor: number | null; baseMinor: number } => {
  const totalMinor = orderTotalMinor(order.total);
  // A total that cannot be priced leaves no cap. `orderTotalMinor` multiplies by a hundred, so a
  // total whose hundredfold overflows is Infinity rather than a figure, and `Math.max(0, Infinity
  // - x)` is Infinity: a cap nothing can show, nothing can send, and no pin can match. The row
  // keeps no cap and the record write that follows says a person has to price it from the payment
  // record. This is the second line rather than the first - a price bound at the door a seller
  // sets a price through is the first, and it is missing (its own row) - but a figure nobody can
  // price must not reach a queue or a send whatever produced it.
  //
  // The shape is an overflow and not a NaN: a stored NaN total never loads, because Prisma refuses
  // the row's conversion before any field reaches this code, so `Number(total)` is a number here
  // and the only non-finite answer is Infinity. A stored zero or a negative is already clamped by
  // the `Math.max` below, so neither is what this test catches.
  if (!Number.isFinite(totalMinor)) return { owedMinor: null, baseMinor: 0 };
  const committedMinor = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
  const settledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  // A commitment counts against this cap only while something is still going to pay it: a refund
  // the job is retrying, a hand payout a person owes, or a refund already decided. Money something
  // will still pay is not money this queue owes, so pricing it out of the cap is right and pricing
  // it in would queue the same refund twice.
  //
  // A commitment with no status at all is the other shape: nothing carries it. The case that
  // committed it is over and no job and no person is going to send it, so it reverts to owed and
  // this cap has to cover it. Pricing that row off the commitment is what left 250.00 committed and
  // unsettled on a 300.00 order with a cap of 50.00 and nothing anywhere carrying the difference.
  //
  // Told nothing, the caller keeps the commitment as its basis: the classification needs the column,
  // and a site that does not read it must not change shape because of this one.
  // `"refundStatus" in order` rather than `hasOwnProperty.call(order, ...)`: handing the whole row to
  // a call is a shape the unread-input walk cannot follow, and it is right not to - a helper that
  // takes the row can read anything on it. `in` asks the same question of a plain row object and
  // reads the field itself through the access below, so the walk can see both.
  const toldStatus = "refundStatus" in order;
  const carriesACarrier = toldStatus ? Boolean(String(order.refundStatus ?? "").trim()) : true;
  const basisMinor = carriesACarrier ? committedMinor : Math.min(committedMinor, settledMinor);
  return {
    // What a person would owe if the retries stop helping.
    owedMinor: Math.max(0, totalMinor - basisMinor),
    // The marker this cap is measured from, from the same row the cap's refundedMinor came
    // from, so the two figures are from one instant. A cap without a base is priced as though
    // the whole order's history settled against it (row 1300).
    baseMinor: settledMinor,
  };
};

/**
 * The debt a reverted cancellation must not bury.
 *
 * The undo puts a cancelled order back where it was: the status, the delivery step and the refund
 * status restored, and the cap this cancellation queued taken back with them. On most rows that is
 * the whole truth. On a row whose committed figure already covered the order - the shape
 * cancel-refusal.ts describes, 300.00 committed with 200.00 settled - the cancellation neither
 * created that debt nor settled it, and the undo does not either: the row goes back to Paid with
 * `refundStatus` null, and every reader that prices a refund answers 0 for a statusless row
 * (`refundStillOwedMinor`'s own no-status arm). The 100.00 still owed then has no status, no queue
 * and no figure, which is the one failure a money row must not have.
 *
 * So the undo asks this first: what does the restored row still owe, as the money it committed less
 * the money that actually went back. Null means there is nothing to park - nothing committed, or all
 * of it settled - and the row is left exactly as it was, which is what the undo has always done.
 *
 * The figures come from the caller's own read rather than a second one, for the reason the claim and
 * its release arms do: the undo pins them in its where, so the write that parks this debt pins the
 * same two numbers and lands only on the row the undo restored.
 *
 * A committed figure that cannot be priced is not a debt this can park: `orderTotalMinor` multiplies
 * by a hundred, so a total whose hundredfold overflows leaves a non-finite figure, and a cap nothing
 * can send is worse than no cap - the same refusal the claim makes above.
 */
export const revertedCancelDebtArms = (order: {
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
}): { owedMinor: number; baseMinor: number } | null => {
  const committedMinor = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
  const settledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  const owedMinor = committedMinor - settledMinor;
  if (!Number.isFinite(owedMinor) || owedMinor <= 0) return null;
  return { owedMinor, baseMinor: settledMinor };
};

/**
 * The arms an undo carries so it takes back only the cap this cancellation queued.
 *
 * The not-issued undo puts an order back after the provider answered that no refund was
 * issued. It used to write the status, the delivery step and a null refund status and stop
 * there, which left `refundOwedMinor`, `refundSettledBaseMinor` and `refundNote` on a row
 * that had gone back to Paid: `refundStillOwedMinor` then answers the whole order, and
 * `refundOwedReading` prices it, so the seller's own card says a refund is waiting to be
 * sent on an order nobody ever refunded. No queue shows the row, because every queue arm
 * needs a decided refund status and the status is null.
 *
 * Pinned, not cleared blind: the undo's own where proves the row is Cancelled with a
 * pending refund, which is not the same as proving the figure on it is the one this
 * request wrote. A case decision or a settlement landing between the claim and the undo
 * moves these figures, and an unpinned clear would erase that obligation. So each figure is
 * pinned to what this claim computed, and the same predicate the claim uses decides which
 * pin applies: the chargeback-loss arm queues no figures at all (it writes nulls, because
 * the bank already returned the payment), and a pin there would be wrong in the other
 * direction.
 *
 * A pin that misses is not an error. The undo leaves the row Cancelled with a pending
 * refund, which is the state the settle sweep selects and sends - so a refused undo hands
 * the row to the path that owns it. Do not add a retry to it.
 */
export const cancelClaimReleaseArms = (order: {
  status: string;
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  total?: number | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
}): Record<string, any>[] => {
  if (!pricesARefund(order)) return [];
  const { owedMinor, baseMinor } = refundCapThisCancelQueues(order);
  // A total that prices nothing queued no cap, so there is no figure to pin and none to take
  // back: the undo must only match a row that still carries no cap, or it would clear one a
  // decision wrote between the claim and the undo.
  if (owedMinor === null) return [unset("refundOwedMinor")];
  return [
    sameNumberAsRead("refundOwedMinor", owedMinor),
    sameNumberAsRead("refundSettledBaseMinor", baseMinor),
  ];
};

/**
 * What the undo writes to release the cap, beside the status it puts back. Empty on the
 * arm that queued no figures, because there is nothing there for it to take back.
 */
export const cancelClaimReleaseData = (order: {
  status: string;
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
}): Record<string, any> =>
  pricesARefund(order)
    ? { refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null }
    : {};

export type CancelClaimResult = {
  salesRestored: Set<string>;
  /**
   * The rows the cancel released, with what the undo needs to put each one back: the
   * id it was stored under and the dedupe key it carried, so a legacy row comes back
   * without a key it never had.
   */
  releasedRedemptions: {
    id: string;
    couponId: string;
    createdAt: Date;
    dedupeKey: string | null;
  }[];
};

export type CancelClaimOptions = {
  /**
   * What this caller's own door depends on, on top of the id and the status.
   *
   * ANDed with the shared arms below, never instead of them. The option used to be
   * called `guard` and its value replaced the shared arms outright, so a caller that
   * passed one silently cancelled with no `unset("refundStatus")` and no loss arm -
   * the expiry door did exactly that and cancelled a row that carried a refund
   * decision. The name is why: a `guard` reads as the complete guard, and it was
   * only ever one more condition.
   */
  extraGuard?: Record<string, any>[];
  /** Spread into the same write, after the route's own columns, so a caller can override them. */
  extraData?: Record<string, any>;
  asAdmin?: boolean;
  operatorReason?: string;
  /**
   * Who the cancellation belongs to, when the caller knows better than `asAdmin`
   * does: the expiry decision cancels as the platform, not as an operator.
   */
  eventActor?: OrderEventActor;
  /** The person who cancelled, when a person did. */
  operatorId?: string | null;
  /**
   * Whether the caller has already returned this order's units, outside this helper.
   *
   * The helper cannot answer this for itself and must not try. The two shapes it can cancel are not
   * the same shape: a Paid order (and a cash on delivery one completed at checkout) had its stock
   * reservation committed by completion, which moved the units out of the session's hold into the sale
   * (shared.ts, commitReservation) and turned the session's coupon claim into a redemption - so
   * cancelling it has to put the units back and release that redemption. A pending_payment or
   * abandoned order never completed: its units are still in a `stock_reservations` row and its coupon
   * use is still a `coupon_claims` row, both keyed on the checkout session, and its caller releases
   * the reservation itself.
   *
   * Required, and not derived from the status, because a derived "not returned" would skip the
   * restock and do nothing about the hold - this helper has only the caller's transaction, and
   * releaseReservation runs on prisma in its own. The units would then sit in reservedStock: worse
   * than the inflated stock it replaces, and harder to see. The caller states the shape it knows.
   */
  unitsAlreadyReturned: boolean;
};

export const cancelOrderClaim = async (
  tx: Prisma.TransactionClient,
  order: CancelableOrder,
  items: { productId: string; quantity: number }[],
  options: CancelClaimOptions,
): Promise<CancelClaimResult | false> => {
  // Asked here, on this transaction's client, and not only in the route that read the row: a
  // decision landing between that read and this write is a decision this cancel would undo.
  // It is the claim that refuses, which is why a route that forgets to ask is still safe.
  if (await standingDecisionRefusal(tx, String(order.id))) return false;
  // The two optional fields the cancellation reads, resolved once so the writes below do not carry
  // `string | null | undefined` into a where clause.
  const couponCode = order.couponCode ? String(order.couponCode) : null;
  const userId = order.userId ? String(order.userId) : null;
  // The loss question belongs to the claim, not only to the route that read the row. A
  // loss landing between the read and this write makes the row a different row, and the
  // shape written below was decided from the one that was read: a row being refunded must
  // still carry no loss, and a lost row must still carry the loss the decision saw. The
  // question itself is pricesARefund, the one definition the arms above share.
  const defaultGuard = cancelSafetyArms(order);
  // The figures this cancellation queues when it prices a refund, computed once here so the
  // claim's data and the undo's release arms cannot state different numbers.
  const queuedCap = refundCapThisCancelQueues(order);
  const { unitsAlreadyReturned } = options;
  // The status the loss arm below writes, decided from the row's own figure (row 4,439): a
  // cancellation of a row whose refund really went back must not be the write that erases it.
  const refundClose = refundCloseWrite({
    refundedMinor: order.refundedMinor ?? null,
    refundSettledMinor: (order as { refundSettledMinor?: number | null }).refundSettledMinor ?? null,
    providerSaidNone: true,
  });
  const result = await recordOrderEvent(
    tx,
    {
      orderId: order.id,
      kind: "cancelled",
      // Who the fact belongs to. The expiry decision cancels as the platform, and
      // it says so through eventActor rather than by claiming an operator did it.
      actorType: options.eventActor ?? (options.asAdmin ? "admin" : "buyer"),
      actorId: options.operatorId ?? null,
      // A cancellation can only be claimed from the status it read, so the status
      // is the discriminator - and the order's position, because the status alone is
      // not the identity of the fact. An order cancelled, reverted by a provider that
      // refused the refund, and cancelled again is two cancellations, and a key built
      // from the status alone made the second one read as a retry of the first: the
      // courtesy read answered count 0 and the route refused a cancellation that used
      // to work.
      discriminator: `from:${order.status}`,
      position: "rowVersion",
      data: {
        from: order.status,
        deliveryStatus: order.deliveryStatus ?? null,
        operatorReason: options.operatorReason ?? null,
      },
    },
    {
    // The shared arms are an invariant, not a default: a caller's own condition is
    // ANDed onto them. A substitution here is what let one door cancel a row whose
    // money was already decided.
    where: {
      id: order.id,
      status: order.status,
      AND: [...defaultGuard, ...cancelRefundPriceArms(order), ...(options.extraGuard ?? [])],
    },
    data: {
      status: "Cancelled",
      // No deliveryStatus: the ending is the log's own fact now (`wasCancelled`), and this
      // column keeps the parcel's last real step. Writing "Cancelled" here was what made the
      // column unable to say where the parcel got to.

      // Only an order that was paid owes anything. A cash on delivery
      // order that is still Pending had nothing collected, so it gets no
      // refund fields at all: written here, they left refundOwedMinor at
      // the full total on a row that was never paid, and for the length of
      // this request a "pending" refund the lifecycle job would act on.
      ...(order.status === "Paid"
        ? !pricesARefund(order)
          ? {
              // The bank already returned this payment when the chargeback was lost, so
              // the cancellation owes nothing. No owed amount, and the sentence that says why:
              // the close writes the same shape when it abandons a queued refund, and the sweep
              // excludes a row carrying a loss, so no refund is ever sent on this payment.
              //
              // The status is the row's own figure's to decide (row 4,439): a row that records a
              // refund which really went back keeps it priced, with the marker saying the provider
              // reported none on it; a row with no figure is cleared as before.
              ...(refundClose.keepsStatus
                ? {
                    refundStatus: "refunded",
                    refundSettledMinor: refundClose.settledMinor,
                    ...(refundClose.saidNoneAt ? { refundProviderSaidNoneAt: refundClose.saidNoneAt } : {}),
                  }
                : { refundStatus: null }),
              refundOwedMinor: null,
              refundSettledBaseMinor: null,
              refundNote: CHARGEBACK_LOSS_NO_REFUND_NOTE,
            }
          : {
              refundStatus: "pending",
              // Why it is pending, so a refund that gets stuck reaches the
              // queue with a reason instead of a blank line.
              //
              // The card arms used to say "the refund is with the payment provider and has not
              // settled yet", and the queue printed that directly under its own sentence: "whether
              // the payment provider already sent this refund is not known from the order". Two
              // sentences on one row, the first saying the provider's state cannot be read and the
              // second asserting it - on the screen where being wrong costs money, and on rows
              // whose own refund attempt answered "no-provider" (a payment method the platform
              // cannot refund through), where the confident sentence was simply false.
              //
              // This write cannot know what the provider will do next either: it runs before the
              // automatic attempt. So it says what it does know - who ended the order, and that a
              // person is owed the money - and leaves the provider's state unsaid rather than
              // guessed. The cash arm already worked this way; the card arms now match it.
              refundNote: isCashOnDeliveryOrder(order.paymentMethod)
                ? "The buyer paid in cash, so a person has to hand the cash back and record it."
                : options.asAdmin
                  ? `An operator cancelled this order: ${options.operatorReason ?? ""}. The refund needs a person. Whether the payment provider has already sent it is not recorded here.`
                  : "The buyer cancelled: the refund needs a person. Whether the payment provider has already sent it is not recorded here.",
              // The cap and the base, from the one definition the undo's release arms pin
              // against (refundCapThisCancelQueues): both are priced from this caller's row
              // and both are pinned in the where above, so neither can move under the write.
              // Written only when the order's total prices: a total that does not leaves the cap
              // off the row entirely, and the record write that follows says why a person has to
              // price it from the payment record instead.
              ...(queuedCap.owedMinor === null
                ? {}
                : {
                    // Priced by this door from the row, not chosen by a person, written beside the
                    // figure so the cap and its provenance are one statement.
                    refundOwedMinor: queuedCap.owedMinor,
                    refundOwedSource: "cap",
                    refundSettledBaseMinor: queuedCap.baseMinor,
                  }),
            }
        : {}),
      ...(options.extraData ?? {}),
      updatedAt: new Date(),
    },
  });
  if (result.count !== 1) return false;
  const salesRestored = new Set<string>();
  for (const item of unitsAlreadyReturned ? [] : items) {
  // updateMany, not update: a hard-deleted product makes update throw
  // P2025, which used to 500 the whole cancellation. Restocking a
  // product that no longer exists is a no-op; the cancel must proceed.
  // totalSales only comes down while it has something to come down
  // from: an order placed before the counter existed would otherwise
  // drive it negative. Stock is restored either way.
  const restored = await tx.products.updateMany({
    where: { id: item.productId, totalSales: { gte: item.quantity } },
    data: { stock: { increment: item.quantity }, totalSales: { decrement: item.quantity } },
  });
  if (restored.count === 0) {
    await tx.products.updateMany({
      where: { id: item.productId },
      data: { stock: { increment: item.quantity } },
    });
  } else {
    // Remember it, so undoing this cancellation only gives totalSales
    // back on the products it actually took it from.
    salesRestored.add(item.productId);
  }
  }
  // Give the coupon use back too: a cancelled order must not burn the
  // buyer's one-time code forever. The rows are read before they are
  // deleted, because an undo has to be able to put them back: restoring the
  // order and the stock but not the code left the buyer holding a one-time
  // code they had already spent.
  // The row id and key travel with it: the undo restores the rows the cancel
  // released, and it can only do that if it knows which rows they were.
  const releasedRedemptions: {
    id: string;
    couponId: string;
    createdAt: Date;
    dedupeKey: string | null;
  }[] = [];
  // The code text is not a gate and not an identity. This used to skip the whole
  // release when the order row carried no `couponCode`, and the rows it looks for are
  // keyed by `orderId`: the text was never what found them, and it is read only to make
  // a log line say which code a reader is looking at. An order whose text is empty while
  // its rows are not - one created before the field was written, or one whose text was
  // cleared - kept the rows and kept the buyer's use spent, on the path whose own comment
  // above says a cancelled order must not burn the buyer's one-time code. The refund path
  // was fixed the same way in #1520; this is the same gate, one file over.
  if (!unitsAlreadyReturned) {
  const rows = await tx.coupon_redemptions.findMany({
    // The route has always matched on the order and the code, not the buyer: a row written for this
    // order is this order's to give back whatever the order row says about who placed it. The buyer is
    // passed to the allowance below, which is per buyer and does nothing without one.
    where: { orderId: order.id, ...(userId ? { userId } : {}) },
    select: { id: true, couponId: true, createdAt: true, dedupeKey: true },
  });
  // One row at a time, so the set given back and released for the undo
  // is the set removed. deleteMany over the whole read set answers with
  // a count, and a count cannot say which of the rows went: a row another
  // writer removed between the read and the delete would still be given
  // back and released below. A delete by one id removes at most one row,
  // so a call that reports a row is one row this order gave back.
  const removedRows: { id: string; couponId: string; createdAt: Date; dedupeKey: string | null }[] = [];
  for (const row of rows) {
    const gone = await tx.coupon_redemptions.deleteMany({ where: { id: row.id } });
    if (Number(gone?.count ?? 0) > 0) removedRows.push(row);
  }
  const removedCount = removedRows.length;
  if (removedCount > 0) {
    // One row, one use, and each use comes off the coupon row that use names -
    // by id, never by the code text. The text is not an identity: a deleted
    // code releases its text and a new row can take it, so a decrement that
    // went by text would take a use off a code this order never used, and the
    // counter it should have come off would stay high.
    //
    // The floor is the same one claimAndRestock keeps, for the same reason: the
    // rows an order holds and the counter it decrements disagree when a legacy
    // duplicate redemption row exists, and a counter below zero stops limiting
    // the code. A floor, not a fix - the duplicate row is.
    for (const row of removedRows) {
      const givenBack = await tx.discount_codes.updateMany({
        where: { id: row.couponId, usedCount: { gte: 1 } },
        data: { usedCount: { decrement: 1 } },
      });
      if (givenBack.count === 0) {
        const floored = await tx.discount_codes.updateMany({
          where: { id: row.couponId, usedCount: { lt: 1 } },
          data: { usedCount: 0 },
        });
        if (floored.count === 0) {
          logger.warning(
            `Cancelling order ${order.id}: redemption row ${row.id} for code row ${row.couponId}${
              couponCode ? ` (code ${couponCode})` : ""
            } was given back, but its counter matched nothing to floor, so it was already zero or the code row is gone.`,
          );
        }
      }
    }
    // The allowance gives the use back with the row, or the buyer keeps
    // a code their next checkout is refused on.
    for (const row of removedRows) {
      await giveBackCouponUse({
        prisma: tx,
        couponId: row.couponId,
        userId: userId as string,
        // No claim here either: the row is the use, the order names it.
        claimRef: order.id,
      });
    }
    releasedRedemptions.push(...removedRows);
    if (!couponCode) {
      // The order row records no text, so the rows just removed are the only record of
      // which code the uses came off. Named by code row id: that is the identity the
      // counter moved on, and the text would not have found it anyway.
      const codeRows = [...new Set(removedRows.map((row) => row.couponId))];
      logger.info(
        `Cancelling order ${order.id}: ${removedRows.length} coupon use(s) went back on code row(s) ${codeRows.join(", ")} although the order row records no code text; the redemption rows are the record of which code was used.`,
      );
    }
  }
  }
  return { salesRestored, releasedRedemptions };
};

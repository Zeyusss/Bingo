// The claim completeOrders makes on an order it is about to complete.
//
// Two conditions, and both matter: the order must still be in a status the
// caller is allowed to complete from, and it must not be waiting for a person.
// A stranded order - paid after its stock was released - is stamped with
// needsReconciliationAt and left in the status it was read in, which is
// pending_payment, exactly what the cash-on-delivery placement claims by
// default. Without the second condition that placement could complete a
// stranded order over its stamp.
//
// The stamp column is optional, so its filter goes through unset(): on Mongo a
// field that was never written is absent, and Prisma does not match a bare
// { field: null } against an absent field. A plain null here would match no
// rows at all and every COD completion would come back "already placed".
import { unset } from "@packages/libs/mongo/unset";

export const claimableOrderWhere = (
  orderId: string,
  claimFromStatuses: string[],
  // One caller is allowed through the stamp: the admin action that clears it
  // (controllers/order/reconciliation.ts). It clears the stamp in the same
  // update that claims the order, so the order is never left cleared and
  // incomplete - and it is the only place that may pass this, because it
  // re-checks the units first.
  options: { claimStampedOrder?: boolean } = {},
): Record<string, any> => {
  const where: Record<string, any> = {
    id: orderId,
    status: { in: claimFromStatuses },
  };
  if (!options.claimStampedOrder) {
    where.AND = [unset("needsReconciliationAt")];
  }
  return where;
};

/**
 * The claim the buyer's receipt confirmation makes, as a where that can be read and asserted.
 *
 * Every guard the handler's gate reads that another writer can move is repeated here, because the
 * read and the claim are two statements and a writer can land between them: the absence of the
 * stamp, the parcel, the two terminal statuses, and the absence of a delivery dispute. The cash
 * predicate and the ownership check are not repeated because neither can move - `paymentMethod` is
 * fixed at creation and `userId` has no writer at all. `disputeDelivery` writes
 * `deliveryDisputedAt` and moves neither the status nor the stamp, so a dispute committed after the
 * read leaves a where without that clause matching - and stamps a disputed row Paid. The
 * auto-confirm job claims the same transition with the same absent-field form, for the same reason.
 *
 * The status clause admits every status except those two. `ORDER_STATUSES` is five values -
 * pending_payment, Pending, Paid, Cancelled, abandoned - so it also admits pending_payment and
 * abandoned, which the old `status: "Pending"` refused. Neither is reachable for a delivered cash
 * order in the lifecycle, and the negative form is kept because it is the form the page's gate is
 * written in: two readers of one rule, and a status added later is admitted by both rather than
 * silently refused by one.
 *
 * Exported and pure so its shape can be asserted directly: a filter on an optional column has to go
 * through `unset`, and a wrong shape does not throw - it matches no rows and the feature silently
 * does nothing.
 */
export const receiptConfirmClaimWhere = (
  orderId: string,
  /**
   * What the gate actually read, when the caller has it.
   *
   * The step pin is the ordinary guard: the row must still say what the gate saw. It cannot be
   * written as the constant `"Delivered"` any more, because the gate reads the log's head and a
   * column that is behind the log would refuse the very row the gate just accepted (row: a card
   * order whose status column is behind its log refuses every delivery step). So the caller passes
   * the step when the column agrees with the head, and nothing when it does not - in that case the
   * version pin below is what holds the row still, and the column is not the fact being confirmed.
   */
  opts: {
    /**
     * What the column held when the gate read it. Required, because it is the fact this claim can
     * lose: the reversal path guards and moves `deliveryStatus` (`orders.ts:5561`), so a row whose
     * step moved between the read and the write must not take a confirmation. It is a different
     * value from the step the gate accepted - the gate may accept on the log's head while the
     * column lags - and neither is derivable from the other, so both are named.
     */
    columnDeliveryStatus: string | null;
    /** The version the read saw, when the row has one. */
    stateVersion?: number | null;
    /**
     * Whether the order is already paid by the time the receipt is confirmed. True for a card
     * order, whose money the platform collected at checkout; false for cash, where the buyer's
     * confirmation is the moment the order becomes Paid.
     */
    alreadyPaid?: boolean;
  },
) => ({
  id: orderId,
  // The column pinned to what it held. An absent or null column is pinned with `unset`, which is the
  // two-arm match for "not written" and "written null" - a bare `null` here is the bug this file was
  // written about, because it matches only the explicit null and no row checkout creates.
  ...(opts.columnDeliveryStatus ? { deliveryStatus: opts.columnDeliveryStatus } : unset("deliveryStatus")),
  ...(typeof opts.stateVersion === "number" ? { stateVersion: opts.stateVersion } : {}),
  // `Paid` is excluded only where the confirmation is what makes the order paid - a cash order,
  // where the buyer's tap is the fact that the money was collected. A card order is already Paid
  // when it is delivered, so excluding it here refused every card confirmation with a 409. The
  // caller says which shape it is; the `deliveryConfirmedAt` pin below is what stops a second
  // confirmation either way, and it is the same pin on both.
  status: opts.alreadyPaid ? { notIn: ["Cancelled"] } : { notIn: ["Cancelled", "Paid"] },
  // Both optional columns go through `unset`. A plain `deliveryConfirmedAt: null` does not match a
  // row that was never written with the field - and checkout never writes it - so the claim matched
  // zero rows on every order the app creates and the buyer's confirmation answered 409 every time.
  // That is the failure `unset.ts` documents in its own words, and this where was the example of it.
  AND: [unset("deliveryConfirmedAt"), unset("deliveryDisputedAt")],
});

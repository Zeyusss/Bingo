// The status words an order can actually hold.
//
// Both order lists in the product (the admin one and the seller one) read this,
// because their filters had drifted from the data they filter: the admin list
// shows every order with isDeleted:false, which includes the two words a
// checkout writes before money arrives, while its filter accepted only Pending,
// Paid and Cancelled and refused anything else. A row an operator can see but
// cannot select, or hide, is a filter that lies about the list.
//
// pending_payment  a checkout session created the order; no money yet
// Pending          placed and awaiting cash on delivery at the door
// Paid             the card payment settled (the webhook completes the order)
// Cancelled        cancelled by the buyer, the seller, an operator or the sweep
// abandoned        the checkout was given up on and the hold released; the
//                  lifecycle job soft-deletes these, so they only appear while
//                  that sweep has not run yet
import type { RefundState } from "./refund-copy";
import { isRefundState, stateOf } from "./refund-in-flight";
import { refundUnattributedOf } from "./order-state";

export const ORDER_STATUSES = [
  "pending_payment",
  "Pending",
  "Paid",
  "Cancelled",
  "abandoned",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

// What a status is called on a screen. The buyer's order page has said these
// words since it was written; the seller's screens printed the token itself, so
// the same order read "pending_payment" to the seller and "Waiting for payment"
// to the buyer. One map, so neither screen can drift from the other again.
//
// The words are the buyer's, character for character, because moving them must
// not reword a screen that was already right. "pending" in lower case is not a
// status this file lists, but old rows hold it and the buyer page has always
// shown it as "Pending", so it keeps its capital here rather than falling
// through to the fallback.
export const orderStatusLabel = (status?: string): string => {
  switch (status) {
    case "Paid":
      return "Paid";
    case "pending_payment":
      return "Waiting for payment";
    case "Pending":
    case "pending":
      return "Pending";
    case "Ordered":
      return "Ordered";
    case "Delivered":
      return "Delivered";
    case "Cancelled":
      return "Cancelled";
    case "abandoned":
      return "Closed without payment";
    default:
      return status ? status.replace(/_/g, " ") : "";
  }
};

// What a status says about the MONEY, which is a different question from what it is called.
//
// The buyer's order page prints one payment line on an order with no derived money state, and
// that line used to take the status label above - so a delivered order read "Payment Status
// Delivered", a parcel word under a money label, and an unpaid cash order read "Payment Status
// Pending", which claims a payment fact out of a fulfilment one. Removing the label fixed those
// two and took two money words with it: "Waiting for payment" and "Closed without payment" are
// facts about the money that happened to live on the same line, and a buyer on an unpaid order
// was left reading a method and a total with nothing saying whether they owed anything.
//
// So the line is decided here, exhaustively over the enum: a status either has a money statement
// or says nothing about money. `Record<OrderStatus, ...>` is the point - a new status fails to
// compile until someone decides which of those it is, rather than falling through to a label
// nobody chose.
//
//   pending_payment  no money has arrived and the buyer still owes it
//   Pending          cash on delivery, not yet collected: the money has not arrived, and two
//                    existing cases pin this word on a cash order before the door is paid
//   Paid             the claim the label names
//   Cancelled        the order's fate; a cancelled order can have been paid and refunded
//   abandoned        nothing was ever taken and nothing will be
export const MONEY_STATEMENT_FOR_STATUS: Record<OrderStatus, string | null> = {
  pending_payment: "Waiting for payment",
  Pending: "Pending",
  Paid: "Paid",
  Cancelled: null,
  abandoned: "Closed without payment",
};

// The same answer for a stored value the type does not know. Old rows hold words the enum never
// listed - "Delivered" is a delivery status that reached this column, and "pending" is the lower
// case one - and none of them is a money fact, so they answer null rather than echoing a word
// nobody decided.
export const moneyStatementForStatus = (status?: string | null): string | null => {
  if (!status || !isOrderStatus(status)) return null;
  return MONEY_STATEMENT_FOR_STATUS[status];
};

export const isOrderStatus = (value: unknown): value is OrderStatus =>
  typeof value === "string" && (ORDER_STATUSES as readonly string[]).includes(value);

// An order that counts as a sale: the card payment settled. One status, not a
// list, because `Paid` is the only word money arrives under. `Pending` is cash
// on delivery that has not been collected at the door yet, and `pending_payment`
// and `abandoned` are checkouts with nothing behind them.
//
// Refunded orders keep `Paid`, because there is no refunded state in this file,
// so any figure filtered by this still includes money that was given back. That
// question is open; this constant does not answer it.
export const SALE_ORDER_STATUS = "Paid";

// The `where` fragment for it. Spread it into a where, or use it on a relation:
// `prisma.order_items.findMany({ where: { order: saleOrderWhere() } })`.
//
// Soft-deleted rows are out by default: an order removed from the record should
// not read as a sale in the dashboards that hide it. A figure that has to keep
// counting them - the money was taken, and a support number that shrinks when
// someone soft-deletes an order is worse than one that includes it - passes
// { includeDeleted: true }, so the exception is visible at the call site instead
// of living in a second spelling of this predicate.
//
// `isDeleted: false` and not `{ not: true }`: on this Prisma and Mongo client a
// required Boolean has no filter that matches an absent field (measured in
// packages/libs/mongo/unset.ts), so a row written before the column existed is
// invisible either way - and `false` says what it does. That is also why the
// in-memory twin below asks `=== false`: both sides have to answer for the same
// population, or a count and a money figure built from the same rows disagree
// about the same order. The remedy for such a row is
// scripts/backfill-legacy-defaults.mjs, not a second definition of "not deleted".
export const saleOrderWhere = ({
  includeDeleted = false,
}: { includeDeleted?: boolean } = {}) => ({
  status: SALE_ORDER_STATUS,
  ...(includeDeleted ? {} : { isDeleted: false }),
});

/**
 * The same question asked of a row already in memory, not of the database.
 *
 * `isDeleted === false`, not `isDeleted !== true`, so it answers exactly what the
 * where clause above can select. The two used to disagree on a row written before
 * the column existed: the filter cannot match an absent field, so it dropped the
 * row, while `!== true` kept it - a count that excluded a legacy order beside a
 * money figure that included it. Neither can see such a row until
 * scripts/backfill-legacy-defaults.mjs has run; this at least says so on both
 * sides instead of only one.
 */
export const countsAsSale = (order: {
  status?: string | null;
  isDeleted?: boolean | null;
}): boolean => order.status === SALE_ORDER_STATUS && order.isDeleted === false;

// The money figures use this, not saleOrderWhere, so "which orders count" and
// "what a counted order is worth" can change independently. Today they are the
// same filter, down to the population: an order that took money is an order that
// took money. They are two names because the next question - a disputed charge, a
// refund that has not settled - is a money question and must not move a count.
export const netSaleOrderWhere = ({
  includeDeleted = false,
}: { includeDeleted?: boolean } = {}) => saleOrderWhere({ includeDeleted });

/** The columns a money figure needs, in one place so no caller forgets one. */
export const NET_MONEY_SELECT = {
  total: true,
  // The fold's snapshot, because the figure is priced from it as well as from the columns: a row
  // whose log says the refund happened while no column carries it would otherwise be priced at the
  // whole total. Required here for the same reason every other field is - a reader that narrowed
  // this projection would read "no snapshot" as "no fold" and price the row at full value.
  stateProjection: true,
  stateVersion: true,
  // `isDeleted` is here because `countsAsSale` reads it, and it reads it
  // strictly: a row whose column was not selected answers `undefined`, which is
  // not `false`, so every row of the list came back as "no sale" - the whole
  // admin Payments page said "Not paid" including the paid orders. A column the
  // money test reads is selected by the money select.
  isDeleted: true,
  // The fee is read off the order rather than recomputed from the rate:
  // `payment.ts` writes this column from the platform's commission on the order,
  // which Stripe does not collect separately - the whole charge lands on the
  // platform balance. An order paid before the charge stopped carrying an
  // application fee holds the number that charge minted, which is the other
  // reason the column is the record and a rate applied at render time is not. A reader that narrowed its projection would report every order at no
  // fee, which reads as the shop keeping the platform's cut.
  platformFeeMinor: true,
  // The marker that says the number above was written, because the column
  // defaults to 0 and a waived commission is also 0. Without it in the
  // projection every zero-fee order would read as "never recorded".
  platformFeeRecordedAt: true,
  // Which rail moved the money on this order's refund. It feeds `orderMoneyOf`'s
  // `feeReturnedByHand`, which the payments page prints as a sentence beside the fee; the fee
  // itself is the same number with and without it. A projection that left it out would not change
  // a figure - it would lose the sentence, and a commission returned on a refunded order would go
  // back to being unreadable.
  platformFeeKeptAt: true,
  // `paymentMethod` is here because orderMoneyOf reads it to decide the cash
  // branch: a cash order carries no platform fee. It used to arrive by accident,
  // because the shared ORDER_LINE_VIEW happens to select it for every audience,
  // so a reader that narrowed its projection would have turned a cash order's fee
  // into 10% of its total with nothing failing. The column the money module reads
  // is stated by the money select.
  paymentMethod: true,
  refundedMinor: true,
  // What of that actually left, which is what `netRevenueOf` subtracts. A reporting
  // projection that omitted it would read a settled partial refund as a reservation and
  // report the order at full value - the defect this column exists to end.
  refundSettledMinor: true,
  // The figure it stood at when this row's cap was written, so a reader can tell
  // money that settled since the cap from money that settled before it (row 1300).
  refundSettledBaseMinor: true,
  // What a person still owes on the order, which is the "owed, not sent" figure
  // the payments page prints beside the net revenue (row 840).
  refundOwedMinor: true,
  refundStatus: true,
  refundUnattributedAt: true,
  // The bank's loss record, because "at risk" is only at risk while no loss is
  // recorded: a lost chargeback keeps `refundStatus: "disputed"` for good, so a reader
  // filtering on the status alone reports a final loss as money still in play. A row
  // whose column was not selected answers `undefined`, and `undefined` is not `false` -
  // the trap `isDeleted` above records, which made every row of a list read as "no
  // sale" - so a column the money test reads is selected by the money select.
  chargebackLostAt: true,
  // Row 1267: what a person recorded the bank took, read by the seller's reported
  // revenue. `netRevenueOf` must not net it - see the note there.
  chargebackLostMinor: true,
  // Who held the buyer's money, which decides whether a loss was the wallet's to carry.
  // `connectedAccountLossOf` reads it, and a projection that left it out answers `undefined`
  // for every row - and that reader tests `!== "seller"`, so the answer would be 0 on every
  // order and the card's line would go missing on every order that has one, rather than going
  // wrong on one. A figure that silently disappears is the harder failure to notice, which is
  // why the column is stated here instead of arriving by accident.
  //
  // The sharper version of this hazard belongs to a different select: the ledger's arm tests
  // `!== "platform"`, so a column dropped there would fall through to a wrong answer rather
  // than a missing one. That select says so where it lives (seller-ledger-write.ts).
  fundsHeldBy: true,
} as const;

/**
 * The money columns, without the fold snapshot.
 *
 * The snapshot is in `NET_MONEY_SELECT` because a reader that prices from the fold needs it. Two
 * readers do not: a sum over every matching order never prices a fold, and a response boundary must
 * not put the snapshot on the wire. Both take their columns from here, and they are derived from
 * the select rather than written out, so a column added above is a column both of them ask for and
 * the snapshot stays the only thing left behind.
 */
export const NET_MONEY_COLUMNS = (() => {
  const { stateProjection, stateVersion, ...columns } = NET_MONEY_SELECT;
  return columns;
})();

/**
 * What an order kept, in EGP.
 *
 * Refunds never move an order off `Paid` - order-status.ts says so above - so
 * every sum over Paid carried money that had been handed back. The refunded
 * amount is `refundedMinor`, in minor units; `total` is EGP, so the conversion
 * lives here and nowhere else.
 *
 * THIS IS THE PRICING FIGURE, NOT A REPORTED ONE. `orderMoneyOf` prices
 * `sellerEarning` from it and `earningEntryFor` plans the wallet's credit from that,
 * so netting a chargeback loss here would not change what a screen says - it would
 * change what the ledger writes, and a lost order synced for the first time after
 * the loss would plan no earning credit at all. The seller's screens read
 * `reportedRevenueOf`, which subtracts the loss and nothing else.
 *
 * The status decides whether anything is subtracted, because the amount alone
 * cannot say it: `refundRecord` writes the WHOLE order total into `refundedMinor`
 * the moment a refund is committed, with the status left "pending" or "manual",
 * because the column is also the reservation a later case decision is capped
 * against. A hand refund decision writes its amount there before anyone sends it,
 * and case-decision.ts:830-838 says in as many words that the amount is a
 * reservation and not money moved. So:
 *
 *   - status "refunded": the provider has paid it back. What it paid is
 *     subtracted, and with no amount recorded the whole order went back, so it
 *     nets to zero. This is the only status that means the money is out.
 *   - every other status, whatever `refundedMinor` holds: a reservation or a
 *     refund still in flight. Nothing has gone back yet, so the order keeps its
 *     value. That covers a hand refund decision, a queued refund, a partial on a
 *     multi-order payment that has not settled, and a chargeback, which is money
 *     at risk rather than money returned (atRiskOf is the figure for it).
 *   - refundUnattributedAt set with no amount: the money moved but this row
 *     cannot say how much, so it is not counted as revenue at all. Counting it
 *     at full value is the overstating direction.
 *
 * No clamp: a settled refund larger than the order is the one thing here that
 * must not be flattened. It reads negative, because money went out that the shop
 * never took, and that is the anomaly a person has to be able to see.
 */
export const netRevenueOf = (order: {
  // Required, and that is the fix rather than a tidying: every field below is read, so an
  // optional one collapses "the caller did not select this column" into "the row holds nothing"
  // and prices the two the same. A select that misses one is now a compile error at the caller
  // instead of a quiet zero - or, for refundSettledMinor, a partly refunded order reported at
  // full value. Each field is still nullable, and a row that genuinely holds null still reads as
  // null. The fold's answer changes for one caller, and it is the caller that states
  // `refundUnattributedAt`: the admin order page used to omit it and now passes it, so a row
  // carrying the marker with no committed figure reads 0 where it read the order's full value. A
  // caller that still omits the field is unaffected, because an absent field is falsy and the
  // branch below never fires. Nothing printed changes, because that page's own `refundOnRecord`
  // predicate already keeps such a row from reading as paid.
  total: number | null;
  refundedMinor: number | null;
  refundStatus: string | null;
  refundUnattributedAt: Date | string | null;
  refundSettledMinor: number | null;
}, /**
   * What the order's own log says moved, when the caller holds a fold: `settledRefundOfStoredRow`'s
   * answer, or null when there is no fold in hand.
   *
   * A second parameter rather than a field of the object above, because that object's fields are
   * required on purpose - an optional one collapses "the caller did not select this column" into
   * "the row holds nothing". This is a different kind of input: a fold the caller either has or does
   * not, and null says which.
   *
   * It is read on the `refunded` arm only, and as a floor beside the column rather than in place of
   * it: the column is capped at the order's total, so on an order refunded past its value it stops
   * short of the money that went back, and revenue priced from it keeps money the shop returned. The
   * fold's figure is the sum of `refund_settled` amounts, which is what left. The column still wins
   * where it is larger, because a status-only writer can move the status and the committed figure
   * without appending a `refund_settled`, and that row must not price as partly kept.
   */
settledFromFoldMinor: number | null = null): number => {
  const total = Number(order.total ?? 0);
  const recorded = order.refundedMinor ?? null;
  const settled = order.refundSettledMinor ?? null;

  // The money moved but the row cannot attribute it: not revenue at full value.
  if (order.refundUnattributedAt && recorded === null) return 0;


  // A row the provider has refunded in full, whatever its marker says. This comes first
  // because the marker goes stale the other way round: a partial refund settles and sets
  // it, then the rest is refunded by a status-only writer - the refund job, the webhook's
  // promotion, a hand refund - which moves the status and the committed figure and not the
  // marker. Reading the marker first would price a fully refunded order as partly kept.
  // The status rule subtracts `refundedMinor`, which a fully refunded row carries in full.
  //
  // It is also what every row written before the column was read by, so those rows keep
  // the answer they always had: nothing on them says which of their refunds were partials.
  if (order.refundStatus === "refunded") {
    // The larger of the two, never the fold in place of the column.
    //
    // Each of them can be short, in the direction the other covers. The column is capped at the
    // order's total, so a refund that settled past it leaves the column below the money that went
    // back. The fold is silent on a row whose settled refund was recorded by a writer that moved the
    // status and the committed figure without appending `refund_settled` - the shape the paragraph
    // above names, and the reason the marker was never the first figure read here. Taking the larger
    // means neither shape is priced as revenue the shop kept: the fold raises the figure where the
    // cap held the column down, and the column holds it up where the log never named the money.
    //
    // Reading the fold alone was the version of this that regressed the paragraph's shape, and a
    // case pins it: a refunded row whose fold sits below its column still prices from the column.
    const figure = Math.max(recorded ?? 0, settledFromFoldMinor ?? 0);
    return recorded === null && settledFromFoldMinor === null ? 0 : total - figure / 100;
  }

  // What actually left, when the row carries it. This is the field that says money moved
  // rather than that a refund was committed, so it is the one revenue subtracts on a row
  // whose status is not "refunded": a settled partial refund used to keep the order at full
  // value for every reader until the row's status said "refunded", and a settled refund
  // recorded by a caller that did not move the status never got there at all.
  if (settled !== null) {
    return total - Math.max(0, Math.round(Number(settled))) / 100;
  }

  // A reservation, or a refund still in flight. The money has not gone back.
  return total;
};

/**
 * What the seller's screens report as revenue for this order: the pricing figure less
 * a chargeback the bank has decided.
 *
 * The loss is subtracted here and only here. The ledger credits the earning and debits
 * it back at the earning, which is the seller's money moving both ways; the screens
 * report what is left, which is the business's figure. Two questions, two functions, so
 * that a reader cannot collapse them without noticing (row 1267).
 *
 * Not below zero: a loss larger than what the row still prices is a data shape, not a
 * debt the seller owes on this line, and a negative revenue figure would read as one.
 */
/**
 * What an order kept, priced from the one source that can see both halves.
 *
 * `netRevenueOf` prices the columns, and it is right to: they are what record a movement. What it
 * cannot see is the other direction - a row whose log says the refund happened while no column
 * carries a figure, because the status-only writers move the status and the log and never write the
 * money columns. On that row the fold knows and the columns are silent, and pricing it at the whole
 * total is a revenue figure for money that went back.
 *
 * So the two are read together, once, here:
 *   - no fold (no log, or a snapshot this build cannot read): the columns are all there is, and the
 *     figure is `netRevenueOf`'s.
 *   - the fold says the money came back (`refunded`, `partly_refunded`) and no column prices a
 *     refund: the order is not revenue. `refunded` means the whole of it went back; a partly
 *     refunded row with no figure is money out that this row cannot price, and the conservative
 *     direction for a revenue figure is not to count it.
 *   - every other fold state leaves `netRevenueOf`'s answer alone, including `unpaid` - a fold that
 *     is silent is exactly where the columns are allowed to speak, and `columnsSpeakForMoney`
 *     already owns that decision for the readers that ask "did money arrive".
 *
 * The direction is down, and it can now go past 0: this lowers an overstated column figure and never
 * raises one, and on a row the fold prices higher than the column - a refund that settled past the
 * order's total, where the column is capped at the total - the figure goes negative. That is not an
 * accident of arithmetic to be clamped away: money went out that the shop never took, and a seller
 * reading 0 there is being told they kept money they gave back. A figure that reads high is the one
 * that misleads a seller about what they kept.
 */
export const revenueOf = (
  order: {
    total: number | null;
    refundedMinor: number | null;
    refundStatus: string | null;
    refundUnattributedAt: Date | string | null;
    refundSettledMinor: number | null;
  },
  moneyState: string | null | undefined,
  settledFromFoldMinor: number | null = null,
): number => {
  // The fields by name, for the same reason as the call below: a callee handed the row it inspects
  // cannot be seen to read any of it.
  const priced = netRevenueOf({
    total: order.total,
    refundedMinor: order.refundedMinor,
    refundStatus: order.refundStatus,
    refundUnattributedAt: order.refundUnattributedAt,
    refundSettledMinor: order.refundSettledMinor,
  }, settledFromFoldMinor);
  const fold = String(moneyState ?? "");
  if (fold !== "refunded" && fold !== "partly_refunded") return priced;
  const columnPricesARefund =
    Math.round(Number(order.refundedMinor ?? 0)) > 0 ||
    Math.round(Number(order.refundSettledMinor ?? 0)) > 0 ||
    order.refundStatus === "refunded";
  return columnPricesARefund ? priced : 0;
};

/**
 * The unattributed mark standing in the log and not in the column, on a row with no committed
 * figure - the one state `netRevenueOf`'s own guard cannot see, because it is handed the column.
 *
 * `refundedMinor === null` is the same condition that guard applies, restated here rather than
 * approximated: a row that committed part of a refund keeps what it kept, mark or no mark, and
 * zeroing it would move a figure the column already prices correctly.
 */
const markOnlyInTheFold = (
  order: { refundUnattributedAt: Date | string | null; refundedMinor: number | null },
  state: { unattributedAt?: string | null } | null | undefined,
): boolean =>
  !order.refundUnattributedAt &&
  refundUnattributedOf({ refundUnattributedAt: order.refundUnattributedAt, state }) &&
  (order.refundedMinor ?? null) === null;

/**
 * `revenueOf` with the unattributed mark read from both of its homes.
 *
 * `revenueOf` prices the mark from the column, because a reader holding columns and nothing else
 * cannot do better. A screen that also holds the row's fold snapshot can: the fold expresses the
 * mark (`unattributedAt`), so a mark that stands in the log while the column is null would price as
 * clean revenue and overstate by the order's whole total. No writer produces that state today -
 * nothing appends `refund_unattributed` without the column, and the only writer that clears the
 * column appends `refund_attributed` with it - so this closes the shape before a future writer
 * opens it, rather than repairing a figure that is wrong now.
 *
 * The rule between the two homes is `refundUnattributedOf`'s, read there rather than restated: the
 * column wins, the fold may add, and the fold may never take a mark away. A row whose column
 * carries the mark is priced by `revenueOf` itself, unchanged.
 */
export const revenueOfBothHomes = (
  order: {
    total: number | null;
    refundedMinor: number | null;
    refundStatus: string | null;
    refundUnattributedAt: Date | string | null;
    refundSettledMinor: number | null;
  },
  state: { moneyState?: string | null; unattributedAt?: string | null } | null | undefined,
): number => (markOnlyInTheFold(order, state) ? 0 : revenueOf(order, state?.moneyState ?? null));

export const reportedRevenueOf = (order: {
  // Required for the same reason as netRevenueOf's: this passes the whole object to a function
  // that reads every one of these fields, so an optional field here would let a select that
  // missed a column reach the fold as a zero. Only chargebackLostMinor stays optional - the fold
  // reads it with `?? 0` and a missing loss is a real answer, not a column that was not asked for.
  total: number | null;
  refundedMinor: number | null;
  refundStatus: string | null;
  refundUnattributedAt: Date | string | null;
  refundSettledMinor: number | null;
  chargebackLostMinor?: number | null;
}, moneyState: string | null): number => {
  // Required, not optional. While it was optional every remaining caller compiled and ran
  // unchanged, so the compiler never enumerated the readers that had not been converted - and one
  // of them was a seller money screen, which went on reporting the whole total for an order the
  // dashboard beside it priced at zero. A required parameter turns the next one into a type error.
  //
  // The figure below is the same one `revenueOf` prices, less the bank's loss, so a row the log
  // says was refunded with nothing on its columns must not report the whole total here either.
  // The fields passed by name rather than the row itself: a callee handed the object it inspects
  // cannot be seen to read any of it, which is what check-unread-input-fields refuses.
  const priced = revenueOf(
    {
      total: order.total,
      refundedMinor: order.refundedMinor,
      refundStatus: order.refundStatus,
      refundUnattributedAt: order.refundUnattributedAt,
      refundSettledMinor: order.refundSettledMinor,
    },
    moneyState,
  );
  if (priced <= 0) return priced;
  const lost = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0))) / 100;
  return Math.max(0, priced - lost);
};

/** The same read for the figure reported after the bank's loss, which is `revenueOf` less that loss. */
export const reportedRevenueOfBothHomes = (
  order: {
    total: number | null;
    refundedMinor: number | null;
    refundStatus: string | null;
    refundUnattributedAt: Date | string | null;
    refundSettledMinor: number | null;
    chargebackLostMinor?: number | null;
  },
  state: { moneyState?: string | null; unattributedAt?: string | null } | null | undefined,
): number =>
  markOnlyInTheFold(order, state) ? 0 : reportedRevenueOf(order, state?.moneyState ?? null);

/**
 * The recorded loss that came out of the seller's own connected account, in EGP.
 *
 * A destination charge paid the seller at capture, so the money never entered this
 * marketplace's wallet: the ledger's chargeback debit correctly returns null for that
 * order (seller-ledger.ts, `chargebackEntryFor`), because taking the loss out of a
 * balance that never held the money would charge the seller twice for one dispute.
 * `reportedRevenueOf` subtracts the loss anyway, and it is right to: the seller did lose
 * that money. What was missing is the other side of it - a figure a screen can name, so
 * the drop is not left to be worked out against a balance that never moved.
 *
 * Only "seller" answers here. A row that does not say who held the funds is a different
 * claim - the wallet was not debited either, but nothing says where the loss landed -
 * and that one is recorded as a ledger refusal (`chargeback-holder-unknown`) rather than
 * printed on a seller's screen as a fact about their bank account.
 */
export const connectedAccountLossOf = (order: {
  fundsHeldBy?: string | null;
  chargebackLostMinor?: number | null;
}): number => {
  if (order.fundsHeldBy !== "seller") return 0;
  return Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0))) / 100;
};

/**
 * The money a disputed order still stands to lose, in EGP.
 *
 * A chargeback is not a refund: the bank has taken nothing yet and may take
 * nothing, so this is reported beside revenue and never subtracted from it.
 *
 * It is the whole order, not the order less `refundedMinor`. On the only rows
 * this is asked about - orders carrying a dispute - a non-zero `refundedMinor`
 * is the writer's reservation, not money that went back: a case decision records
 * the amount with `moneyMoved: false` while the money has not left, a settled
 * refund writes "refunded" on the order in the same transaction that settles it,
 * the dispute stamp skips an order that is already refunded, and the chargeback
 * handler skips one that is disputed. So a settled partial and a dispute cannot
 * both be true of one order, and 100 with a 40 reservation is 100 at risk: the
 * bank can take the lot, and the reservation is a promise the shop made rather
 * than money the buyer already holds.
 */
export const atRiskOf = (order: { total?: number | null; refundedMinor?: number | null }): number =>
  // `refundedMinor` is deliberately not read. It is in the type because every
  // caller hands over an order row, and a reader who sees it left out deserves the
  // reason in one place: on a disputed row it is the reservation, not money back.
  Math.max(0, Number(order.total ?? 0));

/**
 * What the cap the queue RECORDED still owes, after the money that has settled since it
 * was written, with no view on the order's status.
 *
 * Two readers need this narrower question rather than `refundStillOwedMinor` below:
 *
 * - A row with no recorded cap owes nothing BY THIS MEASURE. `refundStillOwedMinor`
 *   falls back to the order itself for a row whose writer recorded no cap, which is the
 *   right answer to "what might a person still have to send" and the wrong answer to
 *   "does this row record a debt" - every decided row would read as owing its whole
 *   total, and the reconciliation clear would stop naming the status it actually found.
 * - The reconciliation clear asks it BEFORE the status arm, on purpose: a status can be
 *   flipped to "refunded" with the debt left on the row, and `refundStillOwedMinor`
 *   answers zero for exactly that row.
 *
 * Why the settled figure has to come off the cap at all: rows already in the database
 * were written before the base existed, and those carry the WHOLE order total in
 * `refundOwedMinor` beside a settled marker - 300 owed beside 200 settled is 100 to send,
 * not 300. Today's expiry writer does not produce that shape: it computes the debt first
 * and records it with the marker it stood at as the base (settle-pending-refund.ts:313,
 * :519-524, :806-810), so on a row it wrote the cap is already the answer and the base is
 * what stops a later settle being subtracted twice. Both shapes answer 100 here.
 */
export const owedAgainstRecordedCapMinor = (order: {
  total?: number | null;
  refundStatus?: string | null;
  refundOwedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundSettledBaseMinor?: number | null;
}): number => {
  return owedAgainstCapMinor(
    Math.max(0, Math.round(Number(order.refundOwedMinor ?? 0))),
    order.total,
    order.refundSettledMinor,
    order.refundSettledBaseMinor,
  );
};

const owedAgainstCapMinor = (
  recordedMinor: number,
  total?: number | null,
  settled?: number | null,
  baseMinor?: number | null,
): number => {
  // No recorded cap is no recorded debt. The column is null on an order no refund path
  // has touched (prisma/schema.prisma:553-560), and one writer sets it deliberately to
  // say a cancellation owes nothing: the lost chargeback at order-cancel.ts:200-208
  // writes "no refund status, no owed amount" because the bank already returned the
  // payment.
  if (recordedMinor <= 0) return 0;
  const settledMinor = Math.max(0, Math.round(Number(settled ?? 0)));
  // A cap that records the marker it was written beside answers for itself: what is
  // still owed is the cap less the money that settled since that figure, floored at
  // zero. Without this, the order's whole history is charged to one obligation, and
  // a decision made after money already went back reads as fully settled (row 1300).
  if (baseMinor !== null && baseMinor !== undefined) {
    const sinceMinor = Math.max(0, settledMinor - Math.max(0, Math.round(Number(baseMinor))));
    return Math.max(0, recordedMinor - sinceMinor);
  }
  const totalMinor = Math.round(Number(total ?? 0) * 100);
  // No total recorded: there is nothing to subtract the settled figure from, so the cap
  // answers for itself rather than being priced at zero.
  if (totalMinor <= 0) return recordedMinor;
  // A row written before the base existed cannot say which of the two shapes it is, so a
  // guess would move money nobody has measured: it keeps the arithmetic it had.
  return Math.min(recordedMinor, Math.max(0, totalMinor - settledMinor));
};

/**
 * What a person still has to send for this order, in minor units.
 *
 * Two columns answer half the question each, and neither is enough alone.
 *
 * `refundOwedMinor` is the CAP the queue recorded when the row was parked, and
 * nothing lowers it when money moves afterwards: a row queued before a partial
 * settlement landed still says the whole amount, a week later. Reading it alone
 * pays the buyer again for money the provider already sent them.
 *
 * `refundSettledMinor` is the money that actually went back, and it rises with
 * every settlement. Reading it alone is the opposite mistake: on a row whose
 * refund never left - a cancellation whose provider call failed, a cash refund
 * nobody has handed over - it is zero while the buyer is still owed the order.
 * That is why the queue records a cap at all, and why `total - refundedMinor`
 * is not the answer either: refundedMinor carries the whole order as a
 * reservation on exactly those rows.
 *
 * So: the order, less the money that moved, never more than the cap the queue
 * recorded. A row with no cap (queued by a writer that records none, or one
 * from before the column existed) caps at the order itself, which is what the
 * two settle paths used to fall back to - and now minus the money already back.
 *
 * A cap that carries the marker it was written beside (refundSettledBaseMinor)
 * answers for itself: what is still owed is that cap less the money that settled
 * since the marker stood there, because a case decision's cap is what THAT
 * decision owes and the marker is the order's whole history (row 1300). Every
 * other row keeps the arithmetic below, unchanged.
 *
 * A row with no total recorded keeps its cap: there is nothing to subtract the
 * settled figure from, and inventing a total would price the payout at zero.
 * A refunded or disputed order owes nothing: the refund is done, or the bank is
 * holding that money and a seller cannot send a refund into a chargeback. The
 * reservation can stay on the row - the case may yet close as a refund - but it
 * is not a debt to put in front of the seller as one to send.
 */
/**
 * The refund statuses whose amount this system cannot price, when no cap is recorded.
 *
 * The first three are the states the admin queue holds: a refund is waiting for a person or
 * a retry. `failed` is listed although no door in this tree writes it on an order - it is a
 * case-row state, written by `decideCase`'s provider-failure record as the note beside
 * `REFUND_DECIDED_STATES` says - and it stays for the row that arrives that way from outside
 * the code: a restore, a hand edit, a writer older than this note. Such a row has to answer
 * "unpriced", which is what the membership does; without it the row would answer "nothing
 * owed" while its money may be with the shop, and that is the worse error on a money screen.
 * `unverified` is **not** here: it is `verifying`, ahead of both, because a provider that has
 * not answered may already have put the money back (`refundUnverifiedTransition` in
 * `order-refund-record.ts` writes that state when the answer was lost) and the case settle
 * route refuses such a case by name rather than settling it (`case_refund_unverified`, in
 * `settleManualRefund`). With no cap these states would otherwise fall to `total - settled`
 * and sit in "Refunds still to send" at the whole order's value.
 */
export const REFUND_UNPRICED_STATES: readonly RefundState[] = [
  "manual",
  "manual_pending",
  "pending",
  "failed",
];

/**
 * What a row's refund obligation can be said to be, in four answers rather than a number,
 * in this precedence: `verifying`, `priced`, `unpriced`, `none`.
 *
 * `verifying` says the provider has not been read, so no figure and no payment task can be
 * stood behind - it outranks `priced` even when a cap is recorded, because that cap was
 * written before the provider stopped answering. `priced` carries a figure the system stands
 * behind; `unpriced` says a refund is outstanding and its amount is not recorded, which is a
 * different statement from zero; `none` says there is nothing owed. Every screen that prints
 * or sums a refund reads this, so a missing amount cannot become a zero in one place and a
 * whole order in another.
 */
export type RefundOwedReading =
  | { kind: "verifying" }
  | { kind: "priced"; owedMinor: number }
  | { kind: "unpriced" }
  | { kind: "none" };

/**
 * The obligation the order's own log carries, or null when the log priced none.
 *
 * The fold's two figures answer the same question as the cap column and its settled marker, and
 * they are written from one expression in one write by every writer that prices both - the cancel
 * route (`orders.ts:10504-10514`), the case decision's queue-park arm, the reinstated arm, and
 * everything through `recordRefundMovementIn`. Where a writer priced the log and not the column,
 * the column is not a competing account of the same quantity: it is empty.
 *
 * So this answers only for the arm that has no column to price, and it answers null rather than
 * zero when the log priced nothing - `committedMinor` is null on a log whose commitments carried
 * no figure, which is a fact and not a nought.
 */
export const owedFromLogMinor = (
  log?: { committedMinor?: number | null; refundedMinor?: number | null } | null,
): number | null => {
  const committed = log?.committedMinor;
  if (committed === null || committed === undefined) return null;
  const priced = Math.round(Number(committed));
  if (!Number.isFinite(priced)) return null;
  const moved = Math.round(Number(log?.refundedMinor ?? 0));
  return Math.max(0, priced - (Number.isFinite(moved) ? moved : 0));
};

export const refundOwedReading = (
  order: {
    total?: number | null;
    refundStatus?: string | null;
    refundOwedMinor?: number | null;
    refundSettledMinor?: number | null;
    refundSettledBaseMinor?: number | null;
  },
  /**
   * The order's own log, when the caller has it: `state` carries the fold's `committedMinor` and
   * `refundedMinor` on every order payload the screens already receive.
   *
   * Read in ONE arm - the one that has no cap to price - so no row that prints a figure today can
   * print a different one. Where the column is priced it stays the figure, because where both are
   * priced they were written from one expression in one write and a preference between them would
   * only ever choose between two equal numbers.
   */
  log?: { committedMinor?: number | null; refundedMinor?: number | null } | null,
): RefundOwedReading => {
  // The column read through the same accessor the page's other reader uses. `stateOf` trims, and
  // the two lines below are membership tests against literals: a value stored with a trailing space
  // was no state at all here, so an `unverified` row missed `:546`, fell through to the cap arm and
  // answered "priced" - the card offering to settle by hand a row whose provider was never read,
  // which the comment above says nothing may do.
  const status = stateOf(order.refundStatus);
  // Verification outranks price. `unverified` means the provider could not be read, and the case
  // settle route refuses such a case by name until it can (`case_refund_unverified`, in
  // `settleManualRefund`): the money may already have gone back. So a capped unverified row is not a
  // payable figure either. The cap was written before the provider stopped answering, and the
  // transition to `unverified` leaves it alone - `refundUnverifiedTransition` in
  // `order-refund-record.ts` writes the state and the note, and `markUnverified` in
  // `settle-pending-refund.ts` is the pending-to-unverified call site; the attempt claim in that
  // file, which writes `pending` and counts an attempt, is a different write. So the card must not
  // describe the row as money somebody is waiting to send.
  if (status === "unverified") return { kind: "verifying" };
  if (status === "refunded" || status === "disputed") return { kind: "none" };
  const cap = Math.round(Number(order.refundOwedMinor ?? 0));
  if (Number.isFinite(cap) && cap > 0) {
    const owedMinor = owedAgainstRecordedCapMinor(order);
    return owedMinor > 0 ? { kind: "priced", owedMinor } : { kind: "none" };
  }
  if (isRefundState(status, REFUND_UNPRICED_STATES)) {
    // No cap on the row, but the log may carry the commitment. The rows that reach here are the
    // two case-decision arms that price the log and leave the column empty:
    // `case-decision.ts:3114`, which appends on `pending || manual_pending` while the cap is
    // written only on `manual_pending` (`:3067`), and `:3456`, which appends with an empty `data`
    // and no cap in its block. Before this, both told a seller "a refund is outstanding" with no
    // figure while the order's own log held the figure.
    //
    // Deliberately NOT the clear that records a person's figure: that one writes the cap
    // (`cases.ts:3050`, `refundOwedMinor: owedMinor`) in the same write that gates its append, so
    // it has a column to price and never arrives here. The route that nulls the cap is
    // `clearRefundOwed` (`cases.ts:3541`), a different function, and it appends no commitment.
    const fromLog = owedFromLogMinor(log);
    if (fromLog === null) return { kind: "unpriced" };
    // Zero is `none`, the same answer the cap arm gives a covered cap: a commitment the log priced
    // and the money that closed it are the same quantity, and "priced at nothing" is not a figure
    // a screen should print beside a refund.
    return fromLog > 0 ? { kind: "priced", owedMinor: fromLog } : { kind: "none" };
  }
  return { kind: "none" };
};

/**
 * What went back on this order, for a screen that has to print it.
 *
 * The invariant is not "which figure is truest" but "which figure the row was priced by":
 * the printed amount has to equal the amount the row's earning was netted by, or the row
 * contradicts itself. `netRevenueOf` has three arms - a "refunded" status nets by the cap
 * whatever the marker says, every other row nets by what settled, and a reservation row
 * nets by nothing - so the reading is status-first, and it is written here rather than in a
 * screen because the seller's payment row, the buyer's order page (row 2435 adopts this) and
 * anything else printing a refunded figure all ask the same question.
 */
export type RefundedReading =
  | { kind: "settled"; refundedMinor: number }
  | { kind: "cap"; refundedMinor: number }
  | { kind: "none" };

export const refundedReading = (order: {
  refundStatus?: string | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
}): RefundedReading => {
  const capMinor = Math.max(0, Math.round(Number(order.refundedMinor ?? 0)));
  // Status first, because the status is what the earning was netted by. A refunded row whose
  // marker is stale and smaller still reports the cap: printing the marker would put a figure
  // beside an earning that was reduced by a different one.
  if (order.refundStatus === "refunded") {
    return capMinor > 0 ? { kind: "cap", refundedMinor: capMinor } : { kind: "none" };
  }
  const settledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  if (settledMinor > 0) return { kind: "settled", refundedMinor: settledMinor };
  return { kind: "none" };
};

/** Price a new payout from the obligation recorded on the order, not the order total. */
export const refundPayoutPrice = (order: {
  total?: number | null;
  refundedMinor?: number | null;
  refundOwedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundSettledBaseMinor?: number | null;
}):
  | { kind: "cap"; owedMinor: number }
  | { kind: "commitment"; owedMinor: number; committedMinor: number }
  | { kind: "unpriced"; owedMinor: null } => {
  const cap = Math.round(Number(order.refundOwedMinor ?? 0));
  // A covered cap is still a recorded price, even when the display reading says "none".
  if (Number.isFinite(cap) && cap > 0) {
    return {
      kind: "cap",
      owedMinor: owedAgainstCapMinor(cap, order.total, order.refundSettledMinor, order.refundSettledBaseMinor),
    };
  }
  const committedMinor = Math.round(Number(order.refundedMinor ?? 0));
  if (Number.isFinite(committedMinor) && committedMinor > 0) {
    const settledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
    // A buyer can never be owed more than they paid on that order, so the commitment is bounded by
    // the order's own total before the settled money comes off. This arm was treating "not yet
    // settled" as "still owed": on a row carrying 350.00 committed against a 300.00 order with
    // 250.00 settled, the 100.00 difference is a settlement lag and not a debt, and this priced a
    // payout above the order for it - 100.00 offered to a person, and asked of the provider by the
    // sweep, on an order where 350.00 had gone back.
    //
    // Bounding does not fix that conflation; it stops the conflation from paying more than the order
    // ever took, and it leaves the 50.00 that `refundStillOwedMinor` - the reader the queue and the
    // screens use - already answers for the same row ("the order itself is the cap for a queued row
    // whose writer recorded none", :784-790). The two readers now agree because the price is
    // bounded, rather than because one of them rewrote the figure the other priced from.
    //
    // A row whose total cannot be priced keeps the unbounded figure: bounding it to nothing would
    // turn an unpriceable order into a zero payout, which is a different lie.
    const totalMinor = Math.round(Number(order.total ?? 0) * 100);
    const boundMinor =
      Number.isFinite(totalMinor) && totalMinor > 0 ? Math.min(committedMinor, totalMinor) : committedMinor;
    return { kind: "commitment", committedMinor, owedMinor: Math.max(0, boundMinor - settledMinor) };
  }
  // Neither a cancellation status nor a settled amount says what is owed on this row.
  return { kind: "unpriced", owedMinor: null };
};

export const refundStillOwedMinor = (order: {
  total?: number | null;
  refundStatus?: string | null;
  refundOwedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundSettledBaseMinor?: number | null;
  /**
   * When a person closed this row on its recorded chargeback loss, and the loss that close recorded.
   * A caller holding the row passes both; one that does not keeps the arithmetic below, which is
   * what every caller answered before the close could carry a remainder.
   *
   * Both, not either, for the reason `outstandingRefundMinor` gives: the win arm clears the figure
   * and leaves the stamp, and on that row the buyer is owed the remainder again.
   */
  chargebackLossClosedAt?: Date | string | null;
  chargebackLostMinor?: number | null;
}): number => {
  // A refunded or disputed order owes nothing: the refund is done, or the bank is
  // holding that money and a seller cannot send a refund into a chargeback. The
  // reservation can stay on the row - the case may yet close as a refund - but it is
  // not a debt to put in front of the seller as one to send. This is the policy; the
  // arithmetic over a recorded cap is `owedAgainstRecordedCapMinor` above.
  if (order.refundStatus === "refunded" || order.refundStatus === "disputed") return 0;
  // A row a person closed on its recorded loss owes nothing: the close sends no money and says so on
  // the row. The loss must still stand - see the parameter's note.
  if (order.chargebackLossClosedAt && Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0))) > 0) {
    return 0;
  }
  const recordedMinor = Math.max(0, Math.round(Number(order.refundOwedMinor ?? 0)));
  if (recordedMinor > 0) return owedAgainstRecordedCapMinor(order);
  // No cap recorded: no obligation at all on a statusless row, and the order itself is
  // the cap for a queued row whose writer recorded none.
  if (!order.refundStatus) return 0;
  const totalMinor = Math.round(Number(order.total ?? 0) * 100);
  if (totalMinor <= 0) return 0;
  const settledMinor = Math.max(0, Math.round(Number(order.refundSettledMinor ?? 0)));
  return Math.max(0, totalMinor - settledMinor);
};


/**
 * What a case's hand refund still owes, and the one place that answer is written.
 *
 * The route that records a hand payout and the screen that names the figure both ask
 * this, because on one row shape they disagreed: the route paid a row with no base in
 * full while the panel subtracted the order's whole marker (row 1300).
 *
 * The marker is the order's whole history and a decision's cap is incremental, so what
 * settled SINCE the decision is the marker less the figure it stood at when the decision
 * wrote its cap - `settledBaseMinor`. A row written before the base existed cannot say
 * when its money moved, and the order can: `refundSettledAt` is stamped on every settle,
 * so a settle stamped no later than `decidedAt` cannot have landed after the decision,
 * which makes the base the marker itself and the whole decision provably owed. Where the
 * last settle is stamped after the decision, some of the money moved afterwards by an
 * amount the row does not record, and neither the whole decision nor the
 * marker-subtracted figure is honest: that row is `unprovable`, and both callers refuse
 * rather than price it. A row whose status says refunded with no marker is unprovable
 * for the same reason one step earlier: the money is recorded nowhere on it.
 */
export type CaseHandRefundPrice =
  | { kind: "owed"; owedMinor: number }
  | { kind: "covered"; settledSinceDecisionMinor: number }
  | { kind: "no_decision" }
  | { kind: "unprovable" };

export const caseHandRefundPrice = (row: {
  status?: string | null;
  decisionMinor?: number | null;
  settledMinor?: number | null;
  settledBaseMinor?: number | null;
  settledAt?: Date | string | null;
  decidedAt?: Date | string | null;
}): CaseHandRefundPrice => {
  const decisionMinor = Math.max(0, Math.round(Number(row.decisionMinor ?? 0)));
  if (decisionMinor <= 0) return { kind: "no_decision" };
  const settledMinor = Math.max(0, Math.round(Number(row.settledMinor ?? 0)));
  // A row whose status says the refund settled and whose marker is absent records the
  // outcome and not the money. `refundRecord(true, total)` leaves that shape: it writes
  // "refunded" with the committed figure and no marker (orders.ts:1205, 1244, 1344, 2568
  // and shared.ts:444). The lifecycle sweep used to leave it too, and does not any more:
  // the provider answered for the order's own total, so it writes the marker with the
  // status (settle-pending-refund.ts:292 and :461). The marker
  // is the figure everything below subtracts, so an absent one reads as zero and prices
  // the whole decision as still owed - on a refund the provider has already paid, which
  // pays it twice. Refusing sends the row to a person, who can see at the provider what
  // moved; there is no figure this function can name that would not be a guess.
  //
  // "disputed" is deliberately not in this guard. An open dispute is refused before a
  // payout is priced at all (handPayoutBlockedByDispute, case-decision.ts:497), so the
  // only question here is about a refund that is done.
  if (row.status === "refunded" && settledMinor === 0) return { kind: "unprovable" };
  const baseRecorded = row.settledBaseMinor !== null && row.settledBaseMinor !== undefined;
  // A refund that completed needs no base to be priced. The status says the money went back
  // and the marker says how much, so everything on the marker settled - the decision is
  // measured against the marker itself rather than against a baseline the row never kept.
  //
  // Without this a completed refund fell to the no-base branch below, which refuses when the
  // last settle is stamped after the decision: the ordinary order of events, because a case
  // decides and the money moves afterwards. So a refund that had finished read as a figure
  // nobody could prove, and both callers refuse - sending a person to the provider to
  // establish something the row already said.
  //
  // Only the no-base row takes this arm. A row that recorded its base answers exactly as it did
  // before - measured on both trees, `{base: 20000, marker: 30000}` is owed 20000 and
  // `{base: 0, marker: 30000}` is covered 30000 at either - and the zero-marker guard above
  // still refuses the row that records the outcome and not the money, which is the double pay
  // this function exists to stop.
  //
  // What did move is the no-base row whose last settle is stamped BEFORE the decision: it used
  // to be priced at baseline = marker, which said the whole decision was still owed on a refund
  // that had completed, and it now reads the marker as the money that moved. That arm was
  // priced before, so this is a change to a priced answer and not only to a refusal - it is the
  // double pay the function exists to stop, arriving through the provable sub-case instead of
  // the unprovable one.
  if (row.status === "refunded" && !baseRecorded) {
    return settledMinor >= decisionMinor
      ? { kind: "covered", settledSinceDecisionMinor: settledMinor }
      : { kind: "owed", owedMinor: decisionMinor - settledMinor };
  }
  let baselineMinor: number;
  if (baseRecorded) {
    baselineMinor = Math.max(0, Math.round(Number(row.settledBaseMinor)));
  } else {
    const decidedAt = row.decidedAt ? new Date(row.decidedAt) : null;
    const settledAt = row.settledAt ? new Date(row.settledAt) : null;
    const provable =
      decidedAt !== null &&
      !Number.isNaN(decidedAt.getTime()) &&
      (settledAt === null || Number.isNaN(settledAt.getTime()) || settledAt.getTime() <= decidedAt.getTime());
    if (!provable) return { kind: "unprovable" };
    baselineMinor = settledMinor;
  }
  const settledSinceDecisionMinor = Math.max(0, settledMinor - baselineMinor);
  if (settledSinceDecisionMinor >= decisionMinor) return { kind: "covered", settledSinceDecisionMinor };
  return { kind: "owed", owedMinor: decisionMinor - settledSinceDecisionMinor };
};

/**
 * What a person still owes on this order, in EGP: the cap the queue recorded,
 * less the money that has already gone back (see refundStillOwedMinor).
 *
 * It is never subtracted from revenue - the money has not gone back - but it is
 * the figure that tells a seller what is waiting to be sent, which is the
 * question the revenue card was answering wrongly by subtracting it.
 */
export const refundOwedOf = (order: {
  total?: number | null;
  refundStatus?: string | null;
  refundOwedMinor?: number | null;
  refundSettledMinor?: number | null;
}): number => refundStillOwedMinor(order) / 100;

// Every state that means a refund decision already exists on this order, so no
// other path may refund it, queue a refund on it, or close it as though a refund
// were owed: "pending" is a refund the job is retrying, "manual" and
// "manual_pending" are refunds the provider would not send, "refunded" is done,
// and "disputed" is the bank's decision about the same money. The chargeback
// handler writes "disputed" on every order of the payment intent that has no
// refund on it, including one still in pending_payment (orders.ts:1188-1213), and
// a refund issued under it pays the buyer while the bank takes the money back
// too, which is what the cancel guard at orders.ts:4314-4325 refuses. The drain
// that queues a session's refunds asks the same question, and the admin
// reconciliation queue asks it of the row it is about to complete, so the list
// lives here where the service and the screen both read it.
//
// "failed" is absent because it is a case-row state, written only on order_cases by
// `decideCase`'s provider-failure record (`refundStatus: recordedStatus` in the transaction that
// records the outcome), never on orders.refundStatus.
//
// "manual_settled" is here for the same reason "unverified" is: it is a case-row state
// too, and it is in the list because the question these readers ask is "is a refund on
// the record", not "what does the order's column say". It used to be answered by a
// special case in `hasRefundOnRecord` (refund-on-record.ts), which is the shape that
// makes a vocabulary lie: the status says the refund is settled and two of its three
// writers paid nobody, so the word alone cannot say who paid - the ledger does, and every
// reader that needs the payer already consults it (`ledgerNamesAPayer`). One definition
// here instead of a list and an exception.
//
// "unverified" is a decision: the refund was committed and only the provider's answer is
// missing. Outside this list, `hasRefundOnRecord` answers false for it, so a person can
// record "nothing was taken" over money that was committed and may already be back, and
// the reconciliation clear can complete an order whose money is in the refund path.
// Not `readonly`: the list is also handed to Prisma as a `notIn` filter (controllers/order/
// cases.ts:3226), and that filter takes a mutable `string[]`. The type is still `RefundState[]`, so
// a word no writer produces is a compile error either way.
export const REFUND_DECIDED_STATES: RefundState[] = ["pending", "manual", "manual_pending", "manual_settled", "refunded", "disputed", "unverified"];

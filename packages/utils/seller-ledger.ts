// The seller wallet's arithmetic, as pure functions.
//
// The wallet answers one question - what can this seller be paid, and why - and
// it answers it from the ledger and nothing else. That only holds if the rules
// that turn an order into ledger rows live in one place that can be read without
// a database, so this file holds them and the writer (order-service
// utils/seller-ledger-write.ts) only does the writing. The integration spec
// re-derives every row from the orders and compares, which is the only way a
// ledger stays believable.
//
// Three rules carry the whole design:
//
//   1. An order earns into the wallet only when the platform is holding its
//      money. `orders.fundsHeldBy` says who is: "platform" after the charge moved
//      onto the platform's account, and absent (or "seller") for a destination
//      charge, where Stripe paid the seller at capture. A wallet that counted
//      those would let a seller withdraw money they already have.
//   2. Money becomes withdrawable when its entry's `availableAt` says so, never
//      when the balance is read. A delivery holds the money for the seller's
//      release delay, because that is the buyer's window to open a case.
//   3. Cash on delivery earns when the cash reaches the platform, not when the
//      order completes: the courier holds the buyer's money in between, so a
//      cash order earns its row at the remittance and not before.
//
// What an order is worth is not decided here. `orderMoneyOf` already answers that
// - net revenue after refunds, less the fee the order recorded - and this file
// converts that answer to piastres so a float cannot round a wallet.
import { TRUST_RELEASE_BUFFER_DAYS, releaseAtFor } from "./trust-ladder";
import { orderMoneyOf } from "./order-money";
import { orderTotalMinorOf } from "./order-total-minor";
import { isCashOnDelivery } from "./payment-method";

/**
 * The wait a seller's money carries when the ladder cannot be read at all, counted from the sale.
 *
 * It is the NEW rung's number rather than the fast one, because a read that failed is not evidence
 * that a seller has earned the shorter hold: the safe direction for a duration is the longer one.
 * The value lives in `trust-ladder.ts` with the rest of the ladder; this name stays because callers
 * that cannot reach the ladder still have to answer a number.
 */

/** The account column every seller row carries. */
export const SELLER_LEDGER_ACCOUNT = "seller";

/**
 * The row types the wallet writes. Each one answers "why did this money move",
 * which is what makes a statement readable a year later without joining anything.
 */
export const SELLER_ENTRY = {
  /** An order's money became the seller's: a credit, dated when it can be withdrawn. */
  earning: "sale_earning",
  /** A refund took part of an earning back: a debit. */
  reversal: "sale_reversal",
  /** The bank took the order's money: a debit, and the seller may go negative. */
  chargeback: "chargeback_loss",
  /**
   * The bank gave the order's money back: a credit that reverses the debit above
   * when a dispute is won or closes in the seller's favour. Its own type rather
   * than a credit wearing chargeback_loss, because the statement has to read as
   * two different things happening.
   */
  chargebackReversal: "chargeback_won",
  /**
   * The commission a settled order was charged, restated because the platform's rate moved: a
   * debit when the rate rose, a credit when it fell. Its own type rather than a second earning,
   * because the statement has to read as a correction to a fee and not as the order earning
   * again - and because the fee itself is never overwritten: what was taken at the mint stays on
   * the order as the fact it is, and this row is the difference between it and the rate in force.
   */
  feeRestated: "fee_restated",
  /** A payout left the platform for the seller: a debit. */
  withdrawal: "withdrawal_paid",
} as const;

export type SellerEntryType = (typeof SELLER_ENTRY)[keyof typeof SELLER_ENTRY];

/** The columns of an order this file reads. A narrower row is a wrong answer, not a smaller one. */
export type OrderForLedger = {
  id: string;
  shopId?: string | null;
  /**
   * When the order was placed: the SALE the trust ladder's clock starts at.
   *
   * There is no separate paid-at column, and the gap between placing an order and paying for it is
   * minutes on every rail this platform has, so the order's own creation is the sale. Cash on
   * delivery does not read it at all: that money dates from the remittance.
   */
  createdAt?: Date | string | null;
  status?: string | null;
  isDeleted?: boolean | null;
  paymentMethod?: string | null;
  total: number | null;
  /**
   * The payment this order belongs to. One payment can carry several orders, which is why
   * it is here: a chargeback's figure is the payment's, and the share of it that belongs to
   * one order cannot be worked out without the others.
   */
  paymentIntentId?: string | null;
  platformFeeMinor?: number | null;
  /**
   * When the fee above was written. The fee column is non-nullable and defaults
   * to 0, so a waived commission and a fee nobody recorded both read 0; this
   * marker is what separates them, and a row that arrives without it has an
   * unknown fee rather than a free order.
   */
  platformFeeRecordedAt?: Date | string | null;
  refundedMinor: number | null;
  refundSettledMinor: number | null;
  refundStatus: string | null;
  refundUnattributedAt: Date | string | null;
  /**
   * The order's fold snapshot and the version it was taken at, when the caller's select carries them.
   *
   * The money readers price the refund that MOVED from the fold and the column only as a fallback,
   * because the column is capped at the order's total. A ledger select without these prices the
   * earning from the capped column, so the wallet credit and the reversal sized from it are short by
   * the excess - which is why `ORDER_LEDGER_SELECT` carries them and this type has to be able to
   * hold them. Optional, because a caller that read the columns alone is a caller that gets the
   * column's answer, which is the documented fallback rather than a missing field.
   */
  stateProjection?: unknown;
  stateVersion?: unknown;
  fundsHeldBy?: string | null;
  /**
   * What a person recorded the bank took on this order, written by the
   * reconciliation close. It is the loss the order itself carries, and the second
   * thing that says a chargeback happened: the dispute handler's status is the
   * first, and it cannot be written on an order whose refund is in a case lane.
   */
  chargebackLostAt?: Date | string | null;
  chargebackLostMinor?: number | null;
  deliveryStatus?: string | null;
  deliveredAt?: Date | string | null;
  deliveryConfirmedAt?: Date | string | null;
  /** When the seller marked the order Shipped: the start of clock two's fourteen-day cap. */
  shippedAt?: Date | string | null;
  /**
   * The date the seller declared at shipment, frozen on the Shipped step. Clock two's anchor.
   *
   * Read instead of estimatedDeliveryAt, which the delivery route rewrites on any later step: a
   * seller who could move that column after shipping would be moving the buyer's auto-confirm and
   * their own release with it. Null means no date was declared, and then there is no clock two.
   */
  deliveryDeclaredAt?: Date | string | null;
  cashRemittedAt?: Date | string | null;
};

/**
 * The two values a row's `direction` can hold.
 *
 * The column is a `String` in the schema and Prisma generates it as `string`, so a
 * literal typo at a write site compiles. Spelling the value from here is what makes
 * that typo a type error, and the writer checks it at runtime as well because four of
 * the five write sites are raw creates that no type reaches.
 */
export const LEDGER_DIRECTION = { credit: "credit", debit: "debit" } as const;

export type LedgerDirection = (typeof LEDGER_DIRECTION)[keyof typeof LEDGER_DIRECTION];

/**
 * The direction, or a refusal.
 *
 * Nothing in the schema or the generated client constrains this column, and the two
 * readers disagree about a value that is neither: `walletBalanceOf` below treats
 * everything that is not "debit" as a credit, so the seller can withdraw it, while the
 * order totals require an exact "debit" and would count the same row as never reversed.
 * A row like that is a wrong number in whichever direction the value happens to miss,
 * so the writer refuses it rather than choosing one meaning for it.
 */
export const ledgerDirectionOf = (value: unknown): LedgerDirection => {
  if (value === LEDGER_DIRECTION.credit || value === LEDGER_DIRECTION.debit) return value;
  throw new Error(
    `seller ledger: direction must be "credit" or "debit", got ${JSON.stringify(value)}`,
  );
};

/** One row this file says should exist. The writer adds `shopId` and writes it. */
export type PlannedEntry = {
  entryType: SellerEntryType;
  direction: LedgerDirection;
  amountMinor: number;
  availableAt: Date | null;
  memo: string;
  idempotencyKey: string;
};

const toDate = (value: Date | string | null | undefined): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * What this order is worth to its seller, in piastres, or null when the order
 * cannot say.
 *
 * Null is not zero. `orderMoneyOf` answers null for a card order whose fee was
 * never recorded, and that order's earning is unknown rather than nothing: writing
 * a zero would hand the platform's cut to the shop on the one screen that decides
 * what the shop is paid, which is the direction the money module exists to stop.
 */
export const sellerEarningMinorOf = (order: OrderForLedger): number | null => {
  const money = orderMoneyOf(order);
  if (money.sellerEarning === null) return null;
  const minor = Math.round(money.sellerEarning * 100);
  return Number.isFinite(minor) ? minor : null;
};

/**
 * When a delivered order's money can be withdrawn: from the date the seller declared at shipment,
 * or from the buyer's confirmation when they made one.
 *
 * Two clocks, and the sale is no longer either of them. Clock one runs from the sale and belongs to
 * the seller - ship within the window or the buyer can cancel and be refunded. Clock two runs from
 * the date the seller declares when they ship and belongs to the buyer: the money moves that many
 * days after the declared date. A clock that started on the sale ran whether or not the seller ever
 * promised the buyer a date, which moved the buyer's money on a date nobody told them, so the sale
 * stopped being the fallback anchor. Where no date was declared there is no clock two and this
 * returns null: the order falls into clock one's failure and reaches a person through the repair
 * pass, which is the hole the design keeps on purpose.
 *
 * The buyer's confirmation is the anchor when there is one, and it is the only arm that keeps the
 * delivery-plus-buffer floor: a confirmation can be a misclick, and the buffer is the window to
 * undo it. The declared arm needs no floor - the date the seller declared is the promise, and the
 * cap in `releaseAtFor` is what stops a promise being long enough to be no promise at all.
 *
 * `releaseAtFor` in `trust-ladder.ts` is that arithmetic, and this is the order-shaped reader of it.
 * A row that has not been delivered cannot be dated by this: guessing "now" would release money on
 * the strength of a status somebody typed.
 */
export const releaseAtOf = (
  order: OrderForLedger,
  options: { bufferDays?: number } = {},
): Date | null => {
  if (order.deliveryStatus !== "Delivered") return null;
  return releaseAtFor({
    deliveredAt: order.deliveredAt,
    confirmedAt: order.deliveryConfirmedAt,
    declaredAt: order.deliveryDeclaredAt,
    shippedAt: order.shippedAt,
    bufferDays: options.bufferDays ?? TRUST_RELEASE_BUFFER_DAYS,
  });
};

/**
 * The refund states that mean money is committed but the buyer does not have it back:
 * a manual refund waiting on a person, a refund the provider has not settled, and a hand
 * payout. `refundedMinor` is written for every one of them, which is why it cannot be the
 * test on its own.
 *
 * It is a rule about money rather than a filter detail, and it has two consumers with two
 * different jobs:
 *
 *   the repair sweep's exclusion   `seller-ledger-repair-filters.ts:39` and `:117` - a
 *                                  reserved refund is neither a hold nor a debit, so neither
 *                                  arm may treat the order as settled money.
 *   the wallet's hold population   `seller-ledger-write.ts:527`, explained at `:505` - the
 *                                  seller's share of a reservation is held out of
 *                                  `availableMinor` until the reversal is written.
 *
 * It lives here so that widening the sweep's list cannot silently move the wallet's figure:
 * with one list in the money module, a change to it is a change to both, and it has to be
 * argued as one.
 */
//
// "unverified" is in the list for the reason the hold exists. The settle sweep writes
// that status when the provider could not be read, and it writes only the status and the
// note: `refundedMinor` still carries the committed refund, because the commit happened
// and only the provider's answer is missing. A status outside this list therefore leaves
// the committed figure on the order while the wallet stops holding the share the reversal
// will take back - the seller can withdraw money a reversal is about to reclaim, through a
// status value rather than through a missing row. A refund whose outcome is merely unknown
// is the last one that should release a hold.
export const RESERVATION_REFUND_STATES = ["manual_pending", "pending", "manual", "unverified"] as const;

export const earningKeyOf = (orderId: string): string => `order:${orderId}:earning`;

/**
 * The earning row this order should have, or null when it has none.
 *
 * Null covers every reason an order does not pay its seller: it is not paid, it
 * is soft-deleted, the platform is not holding its money, it has not been
 * delivered, the cash for it has not been remitted, or its fee was never
 * recorded so its earning is unknown.
 */
export const earningEntryFor = (
  order: OrderForLedger,
  options: { bufferDays?: number } = {},
): PlannedEntry | null => {
  if (order.status !== "Paid") return null;
  if (order.isDeleted === true) return null;

  const cash = isCashOnDelivery(order.paymentMethod);
  let availableAt: Date | null;
  if (cash) {
    // The courier held the buyer's money until the remittance. No remittance, no
    // earning row at all - an entry with no date would sit in the balance
    // pretending to be a promise.
    const remittedAt = toDate(order.cashRemittedAt);
    if (!remittedAt) return null;
    availableAt = remittedAt;
  } else {
    // Card money is the platform's from capture, but only when the platform was
    // the one charged. A destination charge paid the seller directly.
    if (order.fundsHeldBy !== "platform") return null;
    // The two fields named, not the bag handed on: the guard that reads this tree refuses a function
    // that takes an options object and passes it whole, because nothing then says which fields it
    // uses. This function reads exactly these two, and the call site is what says so.
    availableAt = releaseAtOf(order, { bufferDays: options.bufferDays });
    if (!availableAt) return null;
  }

  const amountMinor = sellerEarningMinorOf(order);
  if (amountMinor === null) return null;
  if (amountMinor === 0) return null;
  // The fee is taken on the pre-coupon total and split across a session's orders by
  // pre-coupon weight, while an order's revenue is what it charged after its coupon,
  // and nothing clamps a share to the order's own total. So an order a deep coupon
  // left with a small charge can owe more fee than it earned, and its earning is
  // negative. Dropping that share made a session's per-shop earnings add to more than
  // the money that exists, with the platform funding the gap. It is carried as a debit
  // instead: the shop's balance goes negative, the sum holds, and the wallet already
  // prints what the shop owes rather than clamping it.
  const owes = amountMinor < 0;

  return {
    entryType: SELLER_ENTRY.earning,
    direction: owes ? "debit" : "credit",
    amountMinor: Math.abs(amountMinor),
    availableAt,
    memo: owes
      ? `Order ${order.id} earned nothing after its coupon, so this is the platform fee it still owes`
      : cash
        ? `Cash remitted for order ${order.id}`
        // No date in the memo. It said "delivered, released 15 Jan 2027", and the date it named is
        // a projection: the buyer's confirmation moves `availableAt` on the row, and the memo kept
        // the old one, so the seller's statement printed a release date the ledger disagreed with.
        // A stored copy of a computed value is the defect, and it cannot be fixed by writing the
        // date again on a re-date - every row already written carries its own copy. The memo says
        // what happened; the release clause is composed from the column where it is shown
        // (statementNoteOf, seller-ui withdrawals page).
        : `Order ${order.id} delivered`,
    idempotencyKey: earningKeyOf(order.id),
  };
};

/**
 * The reversal row a refund on an earning needs, or null when none is owed.
 *
 * `recordedNetMinor` is what the order's rows say the seller has kept so far -
 * the earning credit less every reversal already written for it - and the
 * difference against what the order is worth now is the money this refund took.
 * It is the net and not the original credit because an order can be refunded
 * twice: comparing a second refund against the credit would take the first
 * refund's share back a second time.
 *
 * Two things gate the row, and both are about the money having actually moved:
 *
 *   the settled state   `refundStatus === "refunded"`. `refundedMinor` is also a
 *                       cap written before the payout - recordRefundedMinor
 *                       reserves the amount a decision is about to refund, and
 *                       releaseRefundedMinor takes that reservation back when the
 *                       payout fails. An append-only debit fired on a reservation
 *                       could not be taken back, so the row waits for the settled
 *                       status instead.
 *
 *   a key that cannot come down
 *                       `reversalSeq` counts the reversals this order already has.
 *                       The key used to carry the order's cumulative refunded
 *                       amount, which is not monotonic: a case reopened through
 *                       releaseRefundedMinor brings it back down, a second genuine
 *                       refund of the same size then rebuilt the same key, and the
 *                       write was read as already done - the seller silently kept
 *                       money the buyer got back. A count of the movements already
 *                       written only ever grows.
 */
/**
 * What the ledger's own rows say the seller still nets for one order: the credits, less every debit
 * the order carries.
 *
 * The reversal is priced as the difference between this and what the order is worth now, so this
 * figure has to be the net of everything that has already been taken - and it was not. It counted
 * the earning and the refunds and left the bank's own debit out, so an order the bank had taken the
 * money back on still read as fully earned, and the reversal a later settled refund wrote took the
 * earning a second time: one payment, two debits, and a seller at minus their own sale.
 *
 * A won dispute is handed back here rather than at each caller: the credit the bank's reversal wrote
 * is money the seller has again, and leaving it out would size the next reversal against a debt the
 * bank has already repaid. Floored at zero because a win can never exceed the debit it answers.
 *
 * One function, because two callers subtract it - the reversal's price and the "what could not be
 * written" diagnostic beside it - and a second spelling is how they come apart.
 */
export const recordedNetOf = (totals: {
  credited: number;
  reversed: number;
  chargedBack: number;
  chargebackReversed: number;
}): number =>
  totals.credited -
  totals.reversed -
  Math.max(0, totals.chargedBack - totals.chargebackReversed);

export const reversalEntryFor = (
  order: OrderForLedger,
  recordedNetMinor: number,
  options: { reversalSeq: number; refundEventId?: string | null },
): PlannedEntry | null => {
  // The reversal is gated on the order's status saying the refund happened, and on
  // nothing else. A partial refund leaves that status untouched, so the caller that
  // watched the money move hands this function a view of the order whose status its
  // refund has earned (`settledViewOf` in seller-ledger-write). Keeping a second
  // switch here - an option that opened the same gate - meant two places decided the
  // same question, and the one inside this function could not be observed by any
  // case: turning it off changed no outcome, which is the definition of dead code in
  // a money path.
  //
  // `refundedMinor` above zero is NOT the test on its own: it is also a reservation
  // written before the payout, and a reservation that fails is released. A debit
  // fired on it could not be taken back.
  if (order.refundStatus !== "refunded") return null;
  const current = sellerEarningMinorOf(order);
  if (current === null) return null;
  const owed = Math.round(recordedNetMinor) - current;
  if (owed <= 0) return null;
  // The event's own identity when the caller has one: two partial refunds of the
  // same payment are two provider refunds with two ids, so they write two rows, and
  // a replay of one carries the same id and writes nothing. The sequence is the
  // fallback for the one path with no event behind it - a hand payout, where the
  // admin queue is a filtered read over orders and has no row of its own.
  const eventId = String(options.refundEventId ?? "").trim();
  const marker = eventId
    ? eventId
    : String(Math.max(1, Math.round(Number(options.reversalSeq) || 1)));
  return {
    entryType: SELLER_ENTRY.reversal,
    direction: "debit",
    amountMinor: owed,
    availableAt: null,
    memo: `Refund on order ${order.id}`,
    idempotencyKey: `order:${order.id}:reversal:${marker}`,
  };
};

/** A chargeback takes the whole order: the bank does not refund a part of it. */
export const chargebackEntryFor = (order: OrderForLedger): PlannedEntry | null => {
  // Two things say the bank took this order's money, and either is enough. The
  // status is the dispute handler's: it marks an order "disputed" when the payment
  // is pulled back. The loss marker is a person's: the reconciliation close records
  // what the bank took. They are not alternatives for the same row, because the
  // handler deliberately refuses to stamp "disputed" over a refund that is still
  // owed - a won dispute has to resume it - and a case's reservation is exactly that.
  // Without this arm the seller kept the earning on every order a case had decided
  // and the platform ate the loss. The key below is one per order, so an order the
  // handler did mark writes one row either way, not two.
  const lostMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
  if (order.refundStatus !== "disputed" && !order.chargebackLostAt && lostMinor <= 0) return null;
  // A recorded loss of zero is a person's answer that the bank took nothing, and it closes
  // this gate rather than opening it. The marker alone is not a loss: `chargeback-loss-rollup`
  // recomputes `chargebackLostMinor` from the dispute's own ledger rows and stamps
  // `chargebackLostAt` on every run, so a recompute after a win - every row a credit, the sum
  // zero - writes exactly the shape that used to open the gate here. What followed was the
  // whole credited earning debited off a dispute the bank decided in the seller's favour,
  // because the amount only caps by the loss when `lostMinor > 0`. `null` still means "not
  // recorded" and keeps the reading it had: the marker opens the gate and the earning is the
  // debit.
  const lossRecorded = order.chargebackLostMinor !== null && order.chargebackLostMinor !== undefined;
  if (lossRecorded && lostMinor === 0) return null;
  // Only money the wallet credited may be taken back out of it. A destination
  // charge paid the seller's own connected account at capture and never entered
  // this wallet; the bank took that money from the seller directly, and debiting
  // the wallet for it would charge the seller twice for one dispute. Absent means
  // unknown, and an unknown destination is not a licence to debit either.
  if (order.fundsHeldBy !== "platform") return null;
  // The debit is what the wallet credited, and it is priced BEFORE the loss is netted
  // out (row 1267): `orderMoneyOf` prices from `netRevenueOf`, which does not read
  // `chargebackLostMinor` at all - the pricing figure the ledger plans from is pinned
  // as one that keeps the loss out, in net-revenue.spec.ts - so the earning here is
  // already the un-netted one and there is no field to blank. The earning is the seller's figure and the loss is the business's,
  // and a bank can take more or less than the earning: on 500 charged with a 50 fee the
  // wallet holds 450, and debiting the 500 a person recorded would take the platform's
  // fee out of the seller on a sale that was reversed. The row whose refund settled has
  // already debited this same earning through its reversal, so charging the recorded
  // loss on top would take one order's money twice.
  const money = orderMoneyOf(order);
  if (money.sellerEarning === null) return null;
  const earnedMinor = Math.round(money.sellerEarning * 100);
  // Capped by the loss a person recorded, when there is one: the earning is what the wallet
  // holds, and the recorded figure is what the bank took. Taking the whole earning when the
  // bank took less is the same defect the per-dispute arm had, from the other side - and the
  // cap only ever lowers the debit, so a recorded loss above the earning still cannot take
  // the platform's fee out of the seller.
  const amountMinor =
    lostMinor > 0 ? Math.min(earnedMinor, lostMinor) : earnedMinor;
  if (amountMinor <= 0) return null;
  return {
    entryType: SELLER_ENTRY.chargeback,
    direction: "debit",
    amountMinor,
    availableAt: null,
    memo: `Chargeback on order ${order.id}`,
    idempotencyKey: `order:${order.id}:chargeback`,
  };
};

/**
 * The idempotency keys of a chargeback, and of the credit that gives it back.
 *
 * Both carry the provider's dispute id, and that is the whole of the fix this pair
 * exists for: a payment can carry a second chargeback after the first, and a key that
 * named only the order made the second dispute's debit look like a row already
 * written - so the bank took the money twice and the wallet carried it once - while
 * the one credit a key-per-order allows was sized from whatever debit the order held,
 * which on a second dispute is the first dispute's. Two disputes, one debit and one
 * credit between them, in whichever direction the second one happened to resolve.
 */
export const chargebackDisputeKeyOf = (orderId: string, disputeId: string): string =>
  `order:${orderId}:chargeback:${disputeId}`;

export const chargebackWonKeyOf = (orderId: string, disputeId: string): string =>
  `order:${orderId}:chargeback:${disputeId}:won`;

/**
 * The two keys written before a chargeback carried its dispute's identity.
 *
 * Rows under them are not rewritten and stay valid: the unique index is on the key
 * column, not on a shape, and a row that says `order:<id>:chargeback` still records
 * the one debit that order had. What changes is that they are only written for an
 * order that has no dispute record at all, and a credit may claim one only once, so
 * a legacy debit can never be given back twice.
 */
export const legacyChargebackKeyOf = (orderId: string): string => `order:${orderId}:chargeback`;

export const legacyChargebackWonKeyOf = (orderId: string): string =>
  `order:${orderId}:chargeback:won`;

/**
 * The seller's share of what a bank took on this order's payment, in minor units, or null
 * when the event carried no figure.
 *
 * The provider reports one disputed amount per payment, and the app copies it onto the
 * dispute row of every order that payment carries. Dividing it by each order's own total
 * would therefore debit the whole figure from every order - three orders on one payment,
 * three times the loss - so the denominator is the payment's own total: the sum of `total`
 * over the orders sharing the payment that are not deleted. That is the only denominator
 * that makes the shares sum to what the bank took, and a payment with a single order
 * reduces to a cap at the bank's figure, which is the overwhelming majority of them.
 *
 * The split is an apportionment, not a fact: nothing in the event says which item was
 * disputed. It is allocated by largest remainder so the parts add up to the whole - equal
 * thirds of 100 minor units are 34, 33 and 33 - with ties broken by order id so the same
 * payment always splits the same way.
 *
 * The payment's total counts every order that carries the intent, deleted or not. Nothing
 * produces a soft-deleted order on a payment intent today - the abandoned-order drain clears
 * the intent as it deletes - but a filter for a state nothing produces is a trap for whoever
 * produces it later: excluding a deleted order would leave its live sibling dividing by a
 * total that omits it, so the deleted order's own share and the sibling's share would both
 * be the whole figure and the payment would be debited twice. Counting it cannot double
 * anything, whatever the state turns out to be.
 *
 * Two fallbacks, stated rather than silent: an unknown figure falls back to the loss a
 * person recorded, and then to null, which leaves the caller its earning-based cap; an order
 * that is not in the payment's list at all - no intent on the order, or a payment read that
 * did not return it - divides by the order's own total, which is a cap at that total rather
 * than the payment's split, and is the one branch here that cannot be checked against a
 * sibling.
 */
export const chargebackShareMinorOf = (input: {
  orderId?: string | null;
  orderTotal?: number | null;
  providerAmountMinor?: number | null;
  orderChargebackLostMinor?: number | null;
  paymentOrders?:
    | ReadonlyArray<{ id?: string | null; total?: number | null; isDeleted?: boolean | null }>
    | null;
}): number | null => {
  const reported = input.providerAmountMinor;
  if (typeof reported !== "number" || !Number.isFinite(reported)) {
    // The provider said nothing about this dispute. That is not hypothetical: the
    // reconciliation close writes a dispute row from a decision the provider reported and
    // does not always carry a figure, and it records the amount a person entered on the
    // order instead. A recorded figure beats an assumption, so it becomes the share - and
    // it needs no apportionment, because it is this order's own loss rather than a figure
    // the payment reported for all of them. Null only when neither exists, and the caller
    // then keeps the earning as its ceiling.
    const recorded = input.orderChargebackLostMinor;
    if (typeof recorded !== "number" || !Number.isFinite(recorded)) return null;
    const recordedMinor = Math.max(0, Math.round(recorded));
    return recordedMinor > 0 ? recordedMinor : null;
  }
  const tookMinor = Math.max(0, Math.round(reported));
  // The shared helper, so an absent total is not a total of zero. It answers NaN for a total it
  // cannot price, and the arm below reads that as the same "cannot apportion" it already gave a
  // zero: the loss is then charged to this order alone, which is the branch the comment above
  // calls the one that cannot be checked against a sibling. What changes is the code saying so
  // rather than a `Math.max(0, ...)` turning the absence into a figure.
  const orderTotalMinor = orderTotalMinorOf(input.orderTotal);
  const orderId = String(input.orderId ?? "");

  const shares = (input.paymentOrders ?? [])
    .filter((row) => row && String(row.id ?? "").length > 0)
    .map((row) => ({
      id: String(row.id),
      totalMinor: Math.max(0, Math.round(Number(row.total ?? 0) * 100)),
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const paymentTotalMinor = shares.reduce((sum, row) => sum + row.totalMinor, 0);
  const mine = shares.find((row) => row.id === orderId);

  if (!mine || paymentTotalMinor <= 0 || !(orderTotalMinor > 0)) {
    return Math.min(tookMinor, orderTotalMinor > 0 ? orderTotalMinor : tookMinor);
  }

  const allocated = shares.map((row) => {
    const exact = tookMinor * row.totalMinor;
    return { id: row.id, base: Math.floor(exact / paymentTotalMinor), remainder: exact % paymentTotalMinor };
  });
  let unallocated = tookMinor - allocated.reduce((sum, row) => sum + row.base, 0);
  const byRemainder = [...allocated].sort(
    (left, right) => right.remainder - left.remainder || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  for (const row of byRemainder) {
    if (unallocated <= 0) break;
    row.base += 1;
    unallocated -= 1;
  }
  return (
    allocated.find((row) => row.id === orderId)?.base ??
    Math.min(tookMinor, orderTotalMinor > 0 ? orderTotalMinor : tookMinor)
  );
};

/**
 * The debit one dispute's chargeback needs, or the shortfall it cannot cover.
 *
 * The amount is the seller's share of what the bank took on this dispute, capped by the
 * order's earning and by what the wallet still holds for that order: `earning` less
 * `alreadyTakenMinor`, the order's net chargeback position (every chargeback debit
 * less every credit already written). The cap is the difference between charging a
 * seller for money they had and charging them twice for one sale: when a second
 * dispute takes an order the first already took, the wallet has nothing left to give,
 * and the platform carries that part rather than the seller paying it twice.
 *
 * A capped debit is NOT silently reduced. `shortfallMinor` is what the dispute took
 * that the wallet could not give up, and the writer records it in `ledger_refusals`
 * with reason `chargeback-exceeds-earning`, which is a row a person works through -
 * the money is then recorded as the platform's loss instead of vanishing from the
 * books because the balance happened to be empty.
 */
export const chargebackEntryForDispute = (
  order: OrderForLedger,
  options: { disputeId: string; alreadyTakenMinor: number; shareMinor?: number | null },
): { entry: PlannedEntry | null; shortfallMinor: number } => {
  // Only money the wallet credited may be taken back out of it, for the reason the
  // per-order arm gives: a destination charge paid the seller directly and the bank
  // took it from them, and an unknown destination is not a licence to debit.
  if (order.fundsHeldBy !== "platform") return { entry: null, shortfallMinor: 0 };
  const money = orderMoneyOf(order);
  if (money.sellerEarning === null) return { entry: null, shortfallMinor: 0 };
  const earningMinor = Math.round(money.sellerEarning * 100);
  if (earningMinor <= 0) return { entry: null, shortfallMinor: 0 };

  const taken = Math.max(0, Math.round(Number(options.alreadyTakenMinor) || 0));
  // What this dispute may take is the seller's share of what the bank took, never more than
  // the order earned. Without a share - an event that carried no figure - the earning stands
  // in for it, which is what this arm did before the share existed.
  const ceilingMinor =
    options.shareMinor === null || options.shareMinor === undefined
      ? earningMinor
      : Math.min(earningMinor, Math.max(0, Math.round(Number(options.shareMinor) || 0)));
  const amountMinor = Math.min(ceilingMinor, earningMinor - taken);
  if (amountMinor <= 0) {
    // The order's whole earning is already given up. The dispute still took money;
    // how much of the seller's share it could not reach is what a person has to see.
    return { entry: null, shortfallMinor: Math.min(earningMinor, taken) };
  }
  return {
    entry: {
      entryType: SELLER_ENTRY.chargeback,
      direction: "debit",
      amountMinor,
      availableAt: null,
      memo: `Chargeback on order ${order.id}`,
      idempotencyKey: chargebackDisputeKeyOf(order.id, options.disputeId),
    },
    shortfallMinor: 0,
  };
};

/**
 * The credit one won dispute needs, sized by that dispute's own debit.
 *
 * The rule the per-order arm states still holds - the credit is what the ledger
 * actually holds as a chargeback debit, never the order's earning - but it is read per
 * dispute now, so a win on the second dispute cannot hand back the first dispute's
 * money. `debitMinor` is the row written under this dispute's key, and a dispute with
 * no debit of its own gets no credit: there is nothing of it in the wallet to return.
 *
 * The key is passed in rather than built here for one case: a debit written before the
 * identity existed is claimed under the legacy key, and only once (see
 * legacyChargebackWonKeyOf).
 */
export const chargebackWonEntryForDispute = (
  order: OrderForLedger,
  options: { idempotencyKey: string; debitMinor: number },
): PlannedEntry | null => {
  const debit = Math.round(Number(options.debitMinor ?? 0));
  if (!Number.isFinite(debit) || debit <= 0) return null;
  return {
    entryType: SELLER_ENTRY.chargebackReversal,
    direction: "credit",
    amountMinor: debit,
    // Dated now, not undated: the money is the seller's the moment the dispute is won,
    // and an undated credit is money the platform does not hold yet.
    availableAt: new Date(),
    memo: `Chargeback reversed on order ${order.id}`,
    idempotencyKey: options.idempotencyKey,
  };
};

/**
 * The identity of the refunds that settled a charge: their provider ids, sorted
 * and joined.
 *
 * Sorted so the same set of refunds always produces the same key whatever order
 * Stripe lists them in - a replay of the same webhook must write nothing - and
 * joined so a second partial refund of the same payment, which adds an id to the
 * set, produces a different key and its own ledger row.
 */
export const refundEventIdOf = (
  refunds: ReadonlyArray<{ id?: string | null }> | null | undefined,
): string | undefined => {
  const ids = (refunds ?? [])
    .map((refund) => String(refund?.id ?? "").trim())
    .filter((id) => id.length > 0)
    .sort();
  return ids.length > 0 ? ids.join("+") : undefined;
};

/** One ledger row as the balance reads it. */
export type LedgerRow = {
  entryType: string;
  direction: string;
  amountMinor: number;
  availableAt?: Date | string | null;
  /**
   * The order this movement belongs to. Needed because a reversal must be charged to the
   * order whose credit it took back: without it, a refund on one order absorbs another
   * order's unreleased credit and the seller is shown money they cannot draw. A row with
   * no orderId cannot be attributed, so its debit comes off available rather than pending.
   *
   * Never feed this function a row set that was limited per order. An order's credit and
   * its reversal have to arrive together, or the reversal looks unattributed and the
   * figure it produces is wrong in the direction that pays money out.
   */
  orderId?: string | null;
};

export type WalletBalance = {
  /**
   * Everything the shop has earned, gross: every credit, less the reversals and
   * chargebacks that took part of it back. It still CONTAINS what has not been
   * released yet and what the courier still holds - see the two figures below -
   * so it is a ceiling, not money in hand, and the name says gross.
   */
  grossEarnedMinor: number;
  /**
   * What the shop can be paid right now: dated credits that have matured, less
   * every debit, less what a case is holding and what a pending request has
   * already claimed. It may be negative - a seller who was paid and then refunded
   * owes the difference, and hiding that would be the one number a seller most
   * needs to see.
   */
  availableMinor: number;
  /**
   * What the shop owes: its debits, each netted against that order's own unreleased credit
   * first, plus a hold, less the credits the shop has already released, floored at zero.
   * Deliberately not "how far availableMinor is under zero": a pending request lowers what
   * can be asked for without being a debt, because it is a claim on money still in the
   * wallet. Zero in the ordinary case.
   */
  owedMinor: number;
  /** Earned and dated, but the release has not come round yet. Part of grossEarnedMinor. */
  pendingReleaseMinor: number;
  /** Earned but not a promise yet - a cash order waiting on its remittance. Part of grossEarnedMinor. */
  awaitingRemittanceMinor: number;
  /** Already paid out. */
  withdrawnMinor: number;
  /** Taken back by refunds. */
  reversedMinor: number;
  /** Taken by the bank. */
  chargedBackMinor: number;
  /** Held back while a case decides the order's money. */
  heldMinor: number;
  /** Requested and not yet decided: it cannot be spent twice. */
  pendingRequestMinor: number;
  /**
   * The seller's share of refunds that are committed but not settled. Part of
   * grossEarnedMinor and still inside the order's value, so it is not a debit and
   * not a movement - it is held, like a case's hold, because the reversal that will
   * take it has not been written yet.
   */
  refundReservedMinor: number;
};

const asDate = (value: Date | string | null | undefined): Date | null => toDate(value);

/**
 * The balance, from the rows.
 *
 * `availableAt` decides availability and nothing else does: a credit dated in the
 * future is pending, a credit dated in the past or now is available. Debits are
 * never dated - a refund, a chargeback and a payout all take effect when they are
 * written - so every debit comes off the available figure.
 *
 * `heldMinor` and `pendingRequestMinor` are passed in because they are states and
 * not movements: a case that is open has not moved money, and a request nobody
 * has decided has not moved money either. Neither is a ledger row, and neither
 * may be folded into a stored total.
 */
/**
 * A balance was asked for without the figures that are subtracted from it.
 *
 * Thrown rather than defaulted: a hold or a reserved refund read as zero overstates what the
 * seller may withdraw, and the figure is used to refuse a payout and to price one. A caller that
 * cannot read the holds has not read the balance.
 *
 * Deliberately a plain `Error`, not an `AppError`. This module is arithmetic and it stays free of
 * the web layer: extending `AppError` here couples every consumer of the ledger to
 * `@packages/error-handler`, and a spec that stubs that module for its own reasons then makes the
 * ledger evaluate `class ... extends undefined` at load and dies before a case runs - which is
 * exactly what three suites did. The translation to a response lives in `errorMiddleware`, keyed on
 * the `code` below, so every handler that can surface this guard answers 409 with the guard's own
 * sentence rather than one door translating and five answering a generic 500.
 */
export class WalletFiguresUnreadable extends Error {
  readonly code = "WALLET_FIGURES_UNREADABLE";

  /**
   * Which reader could not read it, for the log line. Required rather than defaulted: a default
   * would print "walletBalanceOf: ..." for any thrower that forgot to pass it, naming a reader that
   * never ran - and the parameter exists precisely for the second thrower that would forget.
   */
  readonly where: string;

  constructor(
    readonly figure: string,
    where: string,
    /**
     * What the missing figure costs, in the terms of the reader that hit it. The default is the
     * balance, which is what the three subtracted figures cost; a row's own amount costs the total
     * it belongs to, and the log line used to end with the balance sentence for both - accurate one
     * step removed, and wrong for a reader that was never pricing a balance.
     */
    private readonly consequence = "the balance cannot be priced",
  ) {
    // The message is what a seller reads, because `errorMiddleware` echoes it. It used to name the
    // function, the field and an internal verb - "walletBalanceOf: heldMinor was not read, so the
    // balance cannot be priced" - which the verifier saw printed verbatim between three humane
    // sentences on the withdrawals panel. The diagnostic moved to `detail`, which the middleware
    // logs, so the 2am reader still gets the field name and the seller does not.
    //
    // The figures that can appear here are the ones `figureRead` is called with: heldMinor,
    // pendingRequestMinor and refundReservedMinor. `pendingReleaseMinor` is computed from the rows
    // and is not an option on this function, so it can never be the argument - an earlier comment
    // here said it could, which was wrong.
    // The sentence says what a person can act on, and the second half is the part that was
    // missing: the first version invited a retry, and a retry cannot clear a record that is
    // broken. The same shape the withdrawals panel uses for an unreadable row.
    super(
      "Part of your balance could not be read, so we cannot price a withdrawal. Trying again " +
        "will not clear it: a record behind this balance has to be repaired, so please contact support.",
    );
    this.name = "WalletFiguresUnreadable";
    this.where = where;
  }

  /** For the server log, never for the wire: which figure was missing, and where it was read. */
  get detail(): string {
    return `${this.where}: ${this.figure} was not read, so ${this.consequence}`;
  }
}

/**
 * A money row's own amount, or a refusal.
 *
 * The direction it shares with `figureRead` is the one that matters: absence refuses instead of
 * becoming zero. A row whose amount cannot be read is a broken row, not a movement of nothing, and
 * reading it as zero is the direction that costs money - every figure here is subtracted from what a
 * seller may withdraw, so a row contributing nothing overstates the balance.
 *
 * Two differences from `figureRead`, stated because they are deliberate rather than accidental. It
 * accepts a numeric string, where `figureRead` refuses anything that is not a number: a typed
 * `findMany` cannot deliver one, but a raw pipeline can, and one does - `withdrawal-request-rows.ts`
 * selects a shop's pending `amountMinor` through `aggregateRaw` and passes it on typed `unknown`,
 * exactly as the row stores it, so a row written with a string arrives here as a string. Refusing it
 * would take a whole balance down over a row whose amount is perfectly readable, which is why the
 * belt is worn rather than stored for a day that may already be here. It does not clamp at zero, where `figureRead` does:
 * those three figures are magnitudes subtracted from a total, while a row's sign is carried by its own
 * `direction`, so a negative amount here is corruption that a clamp would hide.
 */
export const rowAmountMinor = (value: unknown, where: string): number => {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(amount)) {
    throw new WalletFiguresUnreadable(
      "a row's amountMinor",
      where,
      "the total that row belongs to cannot be priced",
    );
  }
  return Math.round(amount);
};

export const walletBalanceOf = (
  rows: readonly LedgerRow[],
  options: {
    now: Date;
    heldMinor?: number;
    pendingRequestMinor?: number;
    refundReservedMinor?: number;
  },
): WalletBalance => {
  const now = options.now.getTime();
  let credits = 0;
  let availableCredits = 0;
  let pendingRelease = 0;
  let awaitingRemittance = 0;
  let debits = 0;
  let withdrawn = 0;
  let reversed = 0;
  let chargedBack = 0;

  // Kept per order, because a reversal belongs to the order whose credit it took back.
  // Summing them across the shop lets one order's refund absorb another order's unreleased
  // credit, and the seller is then offered money that is not theirs to withdraw.
  const pendingByOrder = new Map<string, number>();
  const takenBackByOrder = new Map<string, number>();

  for (const row of rows) {
    // The same reader the hold sums use: a row whose amount cannot be read refuses here too, rather
    // than counting as nothing in the figure a payout is priced against.
    const amount = rowAmountMinor(row.amountMinor, "walletBalanceOf");
    const orderId = row.orderId ? String(row.orderId) : null;
    // A direction that is there and is neither of the two is not a row this reader can
    // classify, so it counts in neither total: not a credit, because a row the platform
    // cannot read must not become spending power and the figure above the statement decides
    // how much a seller can ask for; not a debit, because nothing says the money went out.
    // It stays visible on the statement, which draws the row unsigned rather than signing a
    // direction it cannot read (the statement's own rule, #1337). Excluding understates the
    // balance, and understating a withdrawable figure is the safe direction to be wrong in.
    const direction = row.direction ?? null;
    if (direction !== null && direction !== "credit" && direction !== "debit") continue;
    // A row with no direction at all is a credit, not a debit, and that is a different case
    // from the one above: rows written before the column existed carry none, and before it
    // existed every row was a credit. Reading those as debits subtracts money the seller
    // has: the wallet then under-reports what is available, and a guard that asks whether a
    // re-hold would create a debt answers yes when nothing is owed.
    if (direction !== "debit") {
      credits += amount;
      const at = asDate(row.availableAt);
      // An undated credit is cash the platform has not received yet, and it is
      // deliberately not in `pendingByOrder`: if a reversal could be absorbed by it, the
      // debit would be consumed before the platform ever held the money, and the
      // remittance would then date the credit into available with nothing left to charge
      // it to - so a refunded order's money would become withdrawable. Not absorbing it
      // means a refunded unremitted cash order shows available -9000 beside
      // awaitingRemittance 9000, which nets to zero and clears when the remittance dates
      // the credit. That is what master does today; this function does not change it.
      if (!at) awaitingRemittance += amount;
      else if (at.getTime() <= now) availableCredits += amount;
      else {
        pendingRelease += amount;
        if (orderId) pendingByOrder.set(orderId, (pendingByOrder.get(orderId) ?? 0) + amount);
      }
      continue;
    }
    debits += amount;
    if (row.entryType === SELLER_ENTRY.withdrawal) withdrawn += amount;
    else if (row.entryType === SELLER_ENTRY.reversal) {
      reversed += amount;
      if (orderId) takenBackByOrder.set(orderId, (takenBackByOrder.get(orderId) ?? 0) + amount);
    } else if (row.entryType === SELLER_ENTRY.chargeback) {
      chargedBack += amount;
      if (orderId) takenBackByOrder.set(orderId, (takenBackByOrder.get(orderId) ?? 0) + amount);
    }
  }

  // These three are subtracted from what the seller may withdraw, so a missing one read as zero
  // does not round a figure down: it overstates the balance, and the balance is what the request
  // route refuses on and what the pay guard prices. Every caller reads them from the database
  // beside the ledger rows (withdrawal-decide.ts, shop-wallet-figures.ts, wallet.ts,
  // withdrawals.ts), so absence is a broken read rather than "no holds" - a shop with no holds
  // gets a real 0 from the query. Refusing here means a caller cannot price a withdrawal from a
  // field it never read; a caller that wants zero has to say zero.
  const figureRead = (name: string, value: number | undefined): number => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new WalletFiguresUnreadable(name, "walletBalanceOf");
    }
    return Math.max(0, Math.round(value));
  };
  const heldMinor = figureRead("heldMinor", options.heldMinor);
  const pendingRequestMinor = figureRead("pendingRequestMinor", options.pendingRequestMinor);
  const refundReservedMinor = figureRead("refundReservedMinor", options.refundReservedMinor);

  // A refund can land on a credit that has not been released yet: the seller was
  // refunded before the release date, so the money was never theirs to withdraw.
  // That debit is already expressed by a smaller pending release, and charging it
  // to the available figure as well would take it off twice - a wallet reading
  // "9,000.00 coming on the 12th" beside "-9,000.00 available" nets to zero and
  // tells the seller nothing true. The reversal and the chargeback come off the
  // pending release first, and only what is left of them comes off available.
  // Withdrawals are never netted: that money has already left.
  //
  // Per order, not per shop: each order's own reversal comes off that order's own pending
  // credit, and only what is left of it comes off available. A debit on a row with no
  // orderId cannot be matched to anything, so it is not netted against pending at all - it
  // comes off available, which understates the balance rather than overstating it.
  let againstPending = 0;
  for (const [orderId, takenBack] of takenBackByOrder) {
    const pending = pendingByOrder.get(orderId) ?? 0;
    againstPending += Math.min(pending, takenBack);
  }
  const pendingReleaseNet = pendingRelease - againstPending;
  const availableDebits = debits - againstPending;

  return {
    // Earnings only: what the shop took in, less what a refund or a chargeback took
    // back. An owed fee - a coupon that left an order owing the platform's share - is
    // a debit row, so it comes off availableMinor above and reaches the seller as
    // owedMinor, the figure the withdrawals page prints in amber. It is deliberately
    // not subtracted here: gross earned answers "what did this shop take in", and a
    // shop that earned nothing and owes a fee should read 0.00 earned, not a negative
    // that looks like a refund it never had. The two figures do not contradict each
    // other on a screen, because the wallet reports both and the shortfall sentence is
    // the owed one's.
    grossEarnedMinor: credits - reversed - chargedBack,
    availableMinor:
      availableCredits - availableDebits - heldMinor - pendingRequestMinor - refundReservedMinor,
    // The shortfall is what the shop owes, not what it has promised. A request nobody has paid
    // is a claim on money still in the wallet: it lowers what can be asked for - the
    // `pendingRequestMinor` term above - and it never adds a debt. A hold with no credit left
    // behind it is a debt, which is why the hold is in this sum and the request is not.
    // Counting both made a shop holding 1,000 against a 1,000 request read as 1,000 in debt on
    // its own page and in the admin queue, when the truth was 0 available and 0 owed.
    //
    // A reserved refund is money that has not gone back to the buyer yet and a released case
    // means nothing was owed at all, so neither term belongs here: the seller who withdrew
    // everything and then had a refund reserved reads available 0.00, owed 0.00, and the
    // reserved line naming where the money is.
    owedMinor: Math.max(0, availableDebits + heldMinor - availableCredits),
    pendingReleaseMinor: pendingReleaseNet,
    awaitingRemittanceMinor: awaitingRemittance,
    withdrawnMinor: withdrawn,
    reversedMinor: reversed,
    chargedBackMinor: chargedBack,
    heldMinor,
    pendingRequestMinor,
    refundReservedMinor,
  };
};

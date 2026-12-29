// What one order is worth to the shop and to the platform, in EGP.
//
// Two screens used to answer this separately and disagree: the seller's
// Payments page summed `total` and recomputed the fee from the shared rate,
// while the seller dashboard's "Total Revenue" card summed `netRevenueOf`. With
// no refunds the two agreed, which is why a fresh shop never noticed - the
// definition was only wrong once money went back, and then it was wrong in the
// direction that reads as more earnings (row 407).
//
// The money question has one answer, so it is asked here once:
//
//   net revenue  what the order kept, refunds subtracted - `netRevenueOf`, the
//                function the dashboards already use, including its rule that a
//                refund committed but not settled is a reservation and not money
//                returned.
//   fee          the platform's own commission on the order, recorded for
//                reconciliation: `orders.platformFeeMinor` is written when the
//                payment intent is minted (payment.ts, from
//                `platformFeeMinorUnits`). Stripe does not collect it - the whole
//                charge lands on the platform's balance and Stripe takes only its
//                processing fee - so this is the platform's cut of the sale, not
//                an amount taken off the top of a transfer. An order paid before
//                the charge stopped carrying an application fee records the
//                number that charge minted. A cash order carries no fee because
//                nothing was taken online for it.
//   earning      what is left for the shop.
//
// The fee used to be the shared rate applied to the amount kept. That was right
// only while `PLATFORM_FEE_RATE` had not moved since the order was paid: the rate
// is read at render time, so changing it retroactively restated every historical
// order's fee, and it disagreed with the refund, which follows the recorded fee -
// `processRefund` sends `refund_application_fee` from the intent's own
// `application_fee_amount` (processRefund.ts). Two numbers, one about money the
// platform has already taken and one about money it will give back.
//
// So the recorded fee is the answer, and the refund is split against it the way
// Stripe splits it: proportionally to the part of the charge that went back. A
// fully refunded card order leaves no fee behind, and a partial refund leaves the
// same share of the fee that the buyer left behind.
//
// A cash order is the other side of this, and the asymmetry is the rule rather
// than a gap: the platform takes no commission on money the seller collected at
// the door - `recordedFeeMinor` answers 0 for it, and nothing writes the column
// for a cash order - so a cash refund has no fee share to return. The seller's
// earning falls by the whole amount refunded and the platform gives nothing
// back, because it took nothing. The card fee is a share of a sale the platform
// processed; cash has no such share, and a reader should not take one rail's
// split for the other's rule.
//
// The rate is still imported by `packages/utils/platform-fee` for the intent and
// for nothing else; nothing here recomputes a fee from it. A row whose fee was
// never recorded - one written before the column existed, or one whose write in
// `payment.ts` failed and was logged - answers `null` for the fee and for the
// earning, and a screen has to say "not recorded" rather than print a number.
// The remedy for such a row is a backfill, not a second definition of the fee
// computed at render time.
import { revenueOf } from "./order-status";
import { moneyStateOfStoredRow, settledRefundOfStoredRow } from "./order-state";
import { isCashOnDelivery } from "./payment-method";

export type OrderMoney = {
  /** What the order kept, in EGP. */
  netRevenue: number;
  /**
   * The platform's cut of what was kept, in EGP, or null when this order is a
   * card order whose fee was never recorded. Null is not zero: zero is a claim
   * that nothing was taken, and that is a guess here in the same way the
   * recomputed rate was.
   */
  platformFee: number | null;
  /** The shop's share of what was kept, in EGP, or null when the fee is unknown. */
  sellerEarning: number | null;
  /** Whether the fee is a recorded fact about this order. */
  feeRecorded: boolean;
  /**
   * True when the order's refund is committed but has not settled: the whole
   * total is recorded as refunded under a status that is not "refunded". That is
   * a reservation `netRevenueOf` keeps at full value, and a screen that prints
   * the money beside it has to say so, or it reads as settled money.
   */
  refundReserved: boolean;
  /**
   * True when a hand payout closed this order's refund, so the commission above came back from the
   * platform rather than from the provider. It does not change the figure: the commission follows
   * the kept share on both rails, so a full refund returns all of it and a part refund returns its
   * share. What it says is which rail gave it back, so a screen can print the commission as
   * returned rather than as one nobody recorded.
   */
  feeReturnedByHand: boolean;
};

/** An order's total in minor units, the unit the fee is recorded in. */
const totalMinorOf = (total?: number | null): number => Math.round(Number(total ?? 0) * 100);

/**
 * The fee recorded on the order, split by the part of the charge that was kept.
 *
 * `keptMinor` comes from `netRevenueOf`, so the fee follows the same refund rule
 * the revenue does: a reservation keeps the whole order and therefore the whole
 * fee, and money that went back takes its share of the fee with it.
 */
const recordedFeeMinor = (order: {
  total?: number | null;
  paymentMethod?: string | null;
  platformFeeMinor?: number | null;
  platformFeeRecordedAt?: Date | string | null;
}, keptMinor: number, totalMinor: number): number | null => {
  // A cash order has no intent and no fee: the seller collected the whole amount
  // at the door. The column says the same, and this branch is here because the
  // question "was anything taken online" is asked of the payment method, not of a
  // column that defaults to 0.
  if (isCashOnDelivery(order.paymentMethod)) return 0;

  // Nothing recorded: the fee is unknown, not zero. A row whose write in
  // `payment.ts` failed and was logged reads 0 here, and the column is
  // `Int @default(0)` and not nullable, so a document that was never written
  // also reads 0. Reporting that as no fee would hand the platform's cut to the
  // shop on the screen where the shop reads its earnings.
  //
  // A zero can only be told apart from that absence by the marker the fee write
  // puts down with it: `platformFeeRecordedAt`. Since the commission rate became
  // an admin setting, 0 is a rate an admin can choose - a waived commission - so
  // the distinction is real and needs a marker, not a different reading of 0.
  // Without the marker a zero stays unrecorded; a non-zero amount keeps the
  // behaviour it always had.
  const recorded = order.platformFeeMinor;
  if (typeof recorded !== "number" || !Number.isFinite(recorded) || recorded < 0) return null;
  if (recorded === 0 && !order.platformFeeRecordedAt) return null;
  // An order a coupon took to zero still carries its share of the fee, because the
  // fee is taken on the pre-coupon total (payment.ts, and the seller carries the
  // discount by design). Answering null here said the fee was unknown, and the fee
  // repair went hunting for an order that needs none. This is the repair half of the
  // row: the negative earning itself needs no change here, because an order whose
  // coupon left it a small charge has a positive total and never reaches this guard.
  if (totalMinor <= 0) return Math.round(recorded);

  // Nothing went back: the recorded fee, unchanged.
  if (keptMinor >= totalMinor) return Math.round(recorded);

  // Stripe reverses the application fee proportionally to the refunded part of
  // the charge, and this splits the recorded fee the same way. It rounds to the
  // nearest piastre, so a contrived split can differ from Stripe's reversal by
  // one piastre - the same note the row's body carries.
  const share = Math.round((recorded * Math.max(0, keptMinor)) / totalMinor);
  return Math.max(0, Math.min(Math.round(recorded), share));
};

/** Is this order's refund a reservation - committed, not settled? */
export const refundReservedOf = (order: {
  total?: number | null;
  refundedMinor?: number | null;
  refundStatus?: string | null;
}): boolean => {
  const totalMinor = totalMinorOf(order.total);
  const recorded = order.refundedMinor ?? null;
  return (
    totalMinor > 0 &&
    recorded !== null &&
    recorded === totalMinor &&
    order.refundStatus !== "refunded"
  );
};

export const orderMoneyOf = (order: {
  // The five the revenue fold reads are required, so a caller that did not select one is a
  // compile error rather than a zero. The fee fields stay optional: they are read as "not
  // recorded" and a missing one is a real answer the screens say out loud.
  total: number | null;
  refundedMinor: number | null;
  refundStatus: string | null;
  refundUnattributedAt: Date | string | null;
  refundSettledMinor: number | null;
  paymentMethod?: string | null;
  platformFeeMinor?: number | null;
  platformFeeRecordedAt?: Date | string | null;
  platformFeeKeptAt?: Date | string | null;
  // The fold's snapshot, optional because the caller's select decides whether it is there. A row
  // that carries one is priced from it as well as from the columns, so the earning this returns
  // cannot disagree with the revenue line beside it - the seller's Payments screen printed 450
  // against a dashboard that said the order kept nothing. A row whose select does not carry the
  // snapshot (the ledger's do not) prices from the columns exactly as before.
  stateProjection?: unknown;
  stateVersion?: unknown;
}): OrderMoney => {
  // The fold's settled figure rides beside the fold's money state, from the same snapshot: the
  // seller's earning and the clawback sized from it must price the money that went back, and the
  // column is capped at the order's total. A row with no snapshot answers null here and is priced
  // from the column exactly as it was before.
  const netRevenue = revenueOf(order, moneyStateOfStoredRow(order), settledRefundOfStoredRow(order));
  const totalMinor = totalMinorOf(order.total);
  const feeMinor = recordedFeeMinor(order, Math.round(netRevenue * 100), totalMinor);
  const platformFee = feeMinor === null ? null : feeMinor / 100;
  return {
    netRevenue,
    platformFee,
    sellerEarning: platformFee === null ? null : netRevenue - platformFee,
    feeRecorded: feeMinor !== null,
    refundReserved: refundReservedOf(order),
    // Read off the marker the hand-payout close writes, not inferred from the kept share: which
    // rail moved the money is a fact about the refund, and the arithmetic cannot tell them apart.
    feeReturnedByHand: Boolean(order.platformFeeKeptAt),
  };
};

/**
 * What one order contributes to the seller's earnings, and what it could not.
 *
 * The headline a seller reads is not revenue: revenue is what the order kept before the
 * platform took its cut, and printing it as earnings named money the platform had already
 * kept (row 1820). It is the earning - net revenue less the recorded fee - less the
 * chargeback loss a person recorded, because that money is gone and `netRevenueOf`
 * deliberately does not net it (the ledger prices from the un-netted figure, row 1267).
 *
 * Two answers rather than one number, for the same reason every other money reader in this
 * tree returns a shape: a card order whose fee was never recorded has no earning, and null
 * is not zero. `unpriced` says the row exists and cannot be priced; a total that summed
 * around it would name a set it did not measure, which is the defect the count beside the
 * figure exists to stop.
 *
 * The loss is clamped per row - no single order prints negative earnings, because a loss
 * larger than what the row still prices is a data shape rather than a debt on that line -
 * and the clamped excess is returned separately rather than dropped. A total built from
 * clamped rows deducts less than the losses recorded, so it has to be able to say both
 * halves: what it deducted, and what it could not.
 */
export type EarningsReading =
  | { kind: "unpriced" }
  | {
      kind: "priced";
      /** Net revenue less the recorded fee, in minor units. May be negative on a coupon order. */
      earningMinor: number;
      /** How much of the recorded loss this row's earnings could absorb, in minor units. */
      deductedLossMinor: number;
      /** The part of the recorded loss the row had nothing left to absorb, in minor units. */
      excessLossMinor: number;
    };

export const earningsReadingOf = (order: {
  // The same five required fields as the fold it passes the object to, for the same reason: this
  // function hands the whole object on, so an optional field here would let a select that missed a
  // column reach the revenue fold as a zero.
  total: number | null;
  refundedMinor: number | null;
  refundStatus: string | null;
  refundUnattributedAt: Date | string | null;
  refundSettledMinor: number | null;
  paymentMethod?: string | null;
  platformFeeMinor?: number | null;
  platformFeeRecordedAt?: Date | string | null;
  platformFeeKeptAt?: Date | string | null;
  chargebackLostMinor?: number | null;
}): EarningsReading => {
  const money = orderMoneyOf(order);
  if (money.sellerEarning === null) return { kind: "unpriced" };
  const earningMinor = Math.round(money.sellerEarning * 100);
  const lostMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
  // What this row can absorb: its earning, floored at zero. A row that earned nothing
  // absorbs nothing, and its whole loss is excess - which is the honest answer, not a
  // negative earning.
  const absorbableMinor = Math.max(0, earningMinor);
  const deductedLossMinor = Math.min(absorbableMinor, lostMinor);
  return {
    kind: "priced",
    earningMinor,
    deductedLossMinor,
    excessLossMinor: lostMinor - deductedLossMinor,
  };
};

/** What a set of orders is worth to the seller, with the rows it could not price named. */
export type EarningsTotals = {
  /** Earnings less the losses they absorbed, in minor units. The headline. */
  earningsMinor: number;
  /** The recorded losses this set deducted, in minor units. */
  deductedLossMinor: number;
  /** The recorded losses that exceeded their own row's earnings, in minor units. */
  excessLossMinor: number;
  /** Rows with no earning to compute, counted rather than summed. */
  unpricedCount: number;
};

export const earningsTotalsOf = (
  orders: ReadonlyArray<Parameters<typeof earningsReadingOf>[0]>,
): EarningsTotals => {
  const totals: EarningsTotals = {
    earningsMinor: 0,
    deductedLossMinor: 0,
    excessLossMinor: 0,
    unpricedCount: 0,
  };
  for (const order of orders) {
    const reading = earningsReadingOf(order);
    if (reading.kind === "unpriced") {
      totals.unpricedCount += 1;
      continue;
    }
    totals.earningsMinor += reading.earningMinor - reading.deductedLossMinor;
    totals.deductedLossMinor += reading.deductedLossMinor;
    totals.excessLossMinor += reading.excessLossMinor;
  }
  return totals;
};

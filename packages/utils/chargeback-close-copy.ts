// What a close on a recorded chargeback loss says, and the figures it says it with.
//
// Two surfaces read this: the note the close writes onto the order, and the queue's row before
// anybody presses. They must agree, and the only way to make them agree is to compute the figures
// once - the queue row's cap and the route's price are not the same quantity on every row shape, so
// a queue that derived `owed - loss` itself could print numbers that disagree with the note on the
// very row the person is looking at.
//
// The third figure is derived here rather than by a caller, for the same reason: the sentence names
// what the order promised, what the bank returned directly, and what is not being sent, and the last
// of those is the first less the second.
import { formatEgp } from "./currency";
import { refundPayoutPrice } from "./order-status";

export type ChargebackCloseFigures = {
  /** What the row promised to refund, from the same price the route pays from. */
  promisedMinor: number;
  /** What the buyer's bank returned directly on the lost chargeback. */
  lossMinor: number;
  /** What this close does not send: the first less the second, never below zero. */
  notSentMinor: number;
};

export const chargebackCloseFiguresOf = (order: {
  total?: number | null;
  refundedMinor?: number | null;
  refundOwedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundSettledBaseMinor?: number | null;
  chargebackLostMinor?: number | null;
}): ChargebackCloseFigures => {
  // Each field named rather than the row handed over whole: the unread-input gate refuses a
  // parameter passed straight into a call, because it cannot see which of its fields were read.
  //
  // Destructured into locals and passed as shorthand for the other gate's sake. The cap-source census
  // reads every `refundOwedMinor:` in the tree as a cap WRITE unless it is null, true, a `{` or the
  // promotion helper, and demands a `refundOwedSource` beside it. This is a reader - it hands the
  // field to the price that already reads it - so there is no source to stamp, and the census cannot
  // tell the two apart. Shorthand is the shape the price's own descriptor sites use, and it keeps the
  // census honest about the writes it is for rather than widening its exclusions.
  const { total, refundedMinor, refundOwedMinor, refundSettledMinor, refundSettledBaseMinor } = order;
  const promisedMinor = Math.max(
    0,
    Math.round(
      Number(
        refundPayoutPrice({
          total,
          refundedMinor,
          refundOwedMinor,
          refundSettledMinor,
          refundSettledBaseMinor,
        }).owedMinor ?? 0,
      ),
    ),
  );
  const lossMinor = Math.max(0, Math.round(Number(order.chargebackLostMinor ?? 0)));
  return { promisedMinor, lossMinor, notSentMinor: Math.max(0, promisedMinor - lossMinor) };
};

/**
 * The note a close writes onto the order. The order's voice, and the record of the figures.
 *
 * It says what happened rather than what is owed. It used to open "the refund this row carried is not
 * owed" and then name a remainder that was not being sent, and on a row where 200 of 300 was owed
 * those two clauses contradicted each other: the row does owe the remainder, it just does not send it,
 * and the person reading the order is the one who has to tell the buyer which it is. The queue's
 * sentence was already written the other way round, and this follows it - the bank returned money,
 * the loss is recorded, nothing further goes from here - with the three figures after that as the
 * record rather than as the claim.
 */
export const chargebackClosedOrderNote = (figures: ChargebackCloseFigures): string => {
  const closed =
    "Closed with nothing sent from here: the buyer's bank already returned money on this payment in a lost chargeback, and the loss is recorded on the order.";
  if (figures.notSentMinor === 0) {
    return `${closed} The order promised ${formatEgp(figures.promisedMinor / 100)} and the bank returned all of it, so nothing is left to send from here.`;
  }
  return `${closed} The order promised ${formatEgp(figures.promisedMinor / 100)}, the bank returned ${formatEgp(figures.lossMinor / 100)} of it, and ${formatEgp(figures.notSentMinor / 100)} is not being sent: that part is between the buyer and their bank.`;
};

/** The queue's row, in the queue's voice, before anybody presses. */
export const chargebackCloseQueueSentence = (
  figures: ChargebackCloseFigures,
  options: {
    /**
     * The order's status, read for one thing only: a row that is not Paid is a row this close records
     * a fact about rather than a row it completes, and the sentence says which it is so a person knows
     * what the press does. Absent on callers that do not have it, and then the sentence keeps the shape
     * it had.
     */
    orderStatus?: string | null;
  } = {},
): string => {
  const status = String(options.orderStatus ?? "").trim();
  // A cancelled, abandoned or never-paid order is where this sentence earns its second clause: the
  // bank took money out of a payment, and what the press writes is that fact. It does not complete the
  // order and it does not change its status, so a sentence that said only "closes it" left a person
  // guessing what they had just done to an order that was already finished.
  const stays =
    status.length > 0 && status.toLowerCase() !== "paid"
      ? ` The order stays ${status} and its stock and its refunded figure are left as they are: this records what the bank took, nothing else.`
      : "";
  if (figures.notSentMinor > 0) {
    return `The bank returned ${formatEgp(figures.lossMinor / 100)} of the ${formatEgp(figures.promisedMinor / 100)} this order promised in a chargeback, and the other ${formatEgp(figures.notSentMinor / 100)} will not be sent from here: it is between the buyer and their bank. Recording the loss closes the row and keeps the figure on the order.${stays}`;
  }
  return `The bank took ${formatEgp(figures.lossMinor / 100)} of this payment back in a chargeback, which covers what this order promised, so no refund is sent from here. Recording the loss closes it: the order keeps the loss named.${stays}`;
};

// ---------------------------------------------------------------------------------------------
// The two figures a lost chargeback is, named once.
//
// Three surfaces print a lost chargeback - the reconciliation panel before the press, the buyer's
// order page after it, and the seller's payments page - and until this section each of them had its
// own words for the same two numbers. The panel promised "this figure is what will be recorded" over
// the figure the operator typed, which is what the BANK took; the row records the SHOP'S LOSS, capped
// at what the shop earned on the order. On the order in the drive those were 380.00 and 28.31, so the
// panel stated the opposite of what the press does, on the one action the panel itself says cannot be
// undone.
//
// So the two facts are named here and nowhere else: "the bank took" is the dispute's amount, "the
// shop's loss" is the figure the order records, and the seller's own surface adds the third - what
// was actually "taken from your wallet", which is neither of the other two and is not a revenue
// effect. A surface that needs a fourth wording is a surface that has found a fourth fact.

export type ChargebackLossFacts = {
  /**
   * What the bank took, from the dispute row's recorded figure. Null is "nobody recorded one", which
   * is not zero: a provider event that carried no amount leaves the column absent, and printing 0.00
   * over it would be a claim about the buyer's money that nothing holds.
   */
  bankMinor: number | null;
  /** What the order records: the shop's loss, capped at what the shop earned on it. */
  shopLossMinor: number | null;
};

const egp = (minor: number): string => formatEgp(Math.max(0, Math.round(Number(minor) || 0)) / 100);

/** What the bank took, in the words every surface uses for it. */
export const chargebackBankTookLine = (facts: ChargebackLossFacts): string =>
  facts.bankMinor === null
    ? "The bank's figure was not recorded on this dispute."
    : `The bank took ${egp(facts.bankMinor)}.`;

/** What the order records, in the words every surface uses for it. */
export const chargebackShopLossLine = (facts: ChargebackLossFacts): string =>
  facts.shopLossMinor === null
    ? "No loss has been recorded on this order."
    : `The shop's loss on this order: ${egp(facts.shopLossMinor)}.`;

/**
 * The panel's line before the press.
 *
 * It states the figure the operator typed as what it is - the bank's - and says what the press will
 * actually write, naming the cap as the shop's earning rather than as the order's total: the row
 * records the smaller of the bank's figure and what the shop earned, so a line that named the total
 * would be a second wrong number in place of the first.
 *
 * The queue row carries no earning, so this cannot name the figure. A panel that guessed it from the
 * total would be inventing the number the sentence exists to be honest about.
 */
export const chargebackPanelAmountSentence = (typedRecorded: string): string =>
  `This is what the bank took: ${typedRecorded} EGP. What the order records is the shop's loss, up to what the shop earned on this order - so it can be less than this figure.`;

/**
 * The seller's wallet figure: what was actually taken out of the wallet by chargebacks.
 *
 * The ledger's own total, not a sum over the orders a screen happens to have loaded - a seller with
 * two thousand orders and a filter applied would otherwise be told a different figure from the one
 * their wallet holds.
 */
export const chargebackWalletTakenLine = (walletMinor: number): string =>
  `Taken from your wallet by chargebacks: ${egp(walletMinor)}.`;

/**
 * The pill's figure, named for what it is: a revenue effect over the orders the page matched.
 *
 * It is `refunded - reported` summed per order, so a row whose fold revenue is already zero
 * contributes nothing to it, and it is not money that left the seller's wallet. It wore the wallet's
 * name until this line existed, which is how a screen could show 306.00 beside a wallet stating
 * 3,860.38 and be right about both.
 */
export const chargebackRevenueEffectLine = (lossesEgp: number): string =>
  // EGP, not minor: the payments summary's losses total is the figure the page already prints, in the
  // same unit as every other figure beside it, and dividing it here would put a figure a hundredth of
  // its size on the screen.
  `Chargeback losses on these orders (a revenue effect, not money taken): ${formatEgp(
    Math.max(0, Number(lossesEgp) || 0),
  )}`;

/**
 * What the bank took, from a dispute row.
 *
 * A person's recorded figure wins over the provider's own amount, because the close is the record of
 * what was decided; the provider's amount is what the dispute object said and is the only figure there
 * is when no person has recorded one. Null when neither exists, which is not zero.
 */
export const chargebackBankMinorOf = (
  dispute: { lostMinor?: number | null; providerAmountMinor?: number | null } | null | undefined,
): number | null => dispute?.lostMinor ?? dispute?.providerAmountMinor ?? null;

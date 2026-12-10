import { formatEgp } from "./currency";
import { coolingSentence } from "./seller-payout-destinations";
import {
  MINIMUM_MINOR_BY_ISSUER,
  WALLET_CAP_MINOR,
  isPayoutIssuer,
  isWalletIssuer,
} from "./seller-withdrawal";

/**
 * What the request route would actually accept from this seller right now.
 *
 * The screen used to say "you can withdraw up to {available} right now" and enable the
 * button, and the route answered 400 for three reasons the sentence never mentioned: the
 * channel's floor, the wallet caps, and a destination still cooling. A seller with a
 * million available on a wallet read "up to 1,000,000.00", pressed the button, and was
 * told the rail is capped at 60,000 - a screen that offers a choice the server refuses is
 * the dead end this page's own comment at the destination list argues against.
 *
 * So the ceiling here is the same arithmetic the route refuses on, in the same order, and
 * the sentence it returns is what the page prints. Every input is a fact the route reads:
 * the balance the wallet endpoint sends, the recipient's committed figures, the channel's
 * floor, and the destination's opening time.
 *
 * What it cannot see: the rail's own limit on the recipient's wallet, which can still
 * refuse a payout these sums allow. That refusal is the send path's to survive and report,
 * and no amount of client arithmetic here would pre-empt it.
 */
export type WithdrawalBinding =
  | "channel"
  | "cooling"
  | "minimum"
  | "balance"
  | "transaction"
  | "daily"
  | "monthly";

export type WithdrawalCeiling = {
  /** The largest amount the route would accept, in minor units. Zero when nothing can be asked for. */
  ceilingMinor: number;
  /** Which figure set the ceiling, so the sentence can name it. */
  binding: WithdrawalBinding;
  /** The channel's floor, for the caller that wants to print it on its own. */
  minimumMinor: number;
  /** The noun the "More than ..." line uses, so it cannot disagree with the binding. */
  noun: string;
  /**
   * The clause that names what set the ceiling, or null when the balance itself did. One value
   * for both lines below: the sentence and the refusal say the same thing about the same
   * bound, because a screen that gives one reason under the field and another when the figure
   * is too big is a screen that can contradict itself.
   */
  reason: string | null;
  /** The sentence under the amount field, while the typed amount is inside the ceiling. */
  sentence: string;
  /** The line the field shows once the typed amount is over the ceiling. */
  refusal: string;
};

const ceilingSentence = (amountMinor: number, reason: string | null): string =>
  `You can withdraw up to ${formatEgp(amountMinor / 100)} right now${reason ? `: ${reason}` : ""}.`;

/**
 * What the field says when the figure is over the ceiling.
 *
 * It states what is wrong (this is more than you can ask for) and then, from the same clause
 * the sentence above it uses, why the ceiling is where it is. The refusal alone leaves a
 * seller looking at "more than 600.00" with no account of why 600 and not their balance, and
 * the reason is exactly the thing they need to change the figure in front of them.
 */
const overCeilingSentence = (amountMinor: number, noun: string, reason: string | null): string =>
  `More than the ${formatEgp(amountMinor / 100)} ${noun}${reason ? `: ${reason}` : ""}.`;

export const withdrawalCeiling = (input: {
  issuer?: string | null;
  availableMinor?: number | null;
  /**
   * What is left of this recipient's daily cap, in minor units, as the destinations list sends
   * it: the cap minus everything already spent against it, paid payouts included. Null or
   * absent on a rail with no caps, where it is ignored; on a wallet rail an absent figure is
   * read as nothing left rather than as no limit, because a ceiling this module cannot compute
   * must not be one it overstates. Every row the payout-destinations route returns carries both
   * figures (a non-wallet rail gets explicit nulls), so a wallet destination that arrives without
   * them is a second producer that forgot: the seller sees a dead request button, and the fix is
   * in that producer, not here.
   */
  remainingTodayMinor?: number | null;
  /** The same for the business month. */
  remainingThisMonthMinor?: number | null;
  payableAfter?: Date | string | null;
  now?: Date;
}): WithdrawalCeiling => {
  const available = Math.max(0, Math.round(Number(input.availableMinor ?? 0)));
  if (!isPayoutIssuer(input.issuer)) {
    // No destination chosen, so there is no floor and no cap to check against - but the balance
    // is still a fact about the seller, and the page prints it beside the headline that sums the
    // same ledger. So the figure stands and the sentence says what is missing: the channel's
    // rules, which cannot be stated until the channel is.
    return {
      ceilingMinor: available,
      binding: "channel",
      minimumMinor: 0,
      noun: "available",
      reason: null,
      sentence: `You can withdraw up to ${formatEgp(available / 100)} right now. Choose where the money should go: the smallest payout and the wallet caps depend on the channel.`,
      refusal: overCeilingSentence(available, "available", null),
    };
  }
  const minimum = MINIMUM_MINOR_BY_ISSUER[input.issuer];

  // The cooling rule is the route's, not a second copy of it: a new or changed number cannot
  // be paid for a day, and the seller is told the hour it opens rather than that it "cannot
  // be paid yet".
  const cooling = coolingSentence({ payableAfter: input.payableAfter ?? null, now: input.now });
  if (cooling) {
    return {
      ceilingMinor: 0,
      binding: "cooling",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: null,
      sentence: `${cooling} Nothing can be asked for on it until then.`,
      refusal: overCeilingSentence(0, "you can ask for right now", null),
    };
  }

  const wallet = isWalletIssuer(input.issuer);
  const perTransaction = wallet ? WALLET_CAP_MINOR.perTransaction : Number.POSITIVE_INFINITY;
  const remainingDaily = wallet
    ? Math.max(0, Math.round(Number(input.remainingTodayMinor ?? 0)))
    : Number.POSITIVE_INFINITY;
  const remainingMonthly = wallet
    ? Math.max(0, Math.round(Number(input.remainingThisMonthMinor ?? 0)))
    : Number.POSITIVE_INFINITY;

  const ceiling = Math.min(available, perTransaction, remainingDaily, remainingMonthly);

  if (ceiling < minimum) {
    // Nothing can be asked for. The sentence names the figure that is short, because "you
    // have 3,000 available" over a channel whose floor is 112 and a cap of 0 is the kind of
    // half-truth that reads as a bug in the app.
    const capBound = ceiling < available;
    return {
      ceilingMinor: 0,
      binding: "minimum",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: null,
      sentence: capBound
        ? `This destination can take ${formatEgp(ceiling / 100)} more before its cap, and the smallest payout on this channel is ${formatEgp(minimum / 100)}, so nothing can be asked for right now.`
        : `You have ${formatEgp(available / 100)} available, and the smallest payout on this channel is ${formatEgp(minimum / 100)}, so nothing can be asked for yet.`,
      refusal: overCeilingSentence(0, "you can ask for right now", null),
    };
  }

  // A cap that binds is named. "Up to 60,000 today" teaches the seller something; "up to
  // 1,000,000" followed by a refusal teaches them the screen lies.
  if (ceiling === perTransaction) {
    return {
      ceilingMinor: ceiling,
      binding: "transaction",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: `a wallet payout is capped at ${formatEgp(WALLET_CAP_MINOR.perTransaction / 100)} per request`,
      sentence: ceilingSentence(ceiling, `a wallet payout is capped at ${formatEgp(WALLET_CAP_MINOR.perTransaction / 100)} per request`),
      refusal: overCeilingSentence(ceiling, "you can ask for right now", `a wallet payout is capped at ${formatEgp(WALLET_CAP_MINOR.perTransaction / 100)} per request`),
    };
  }
  if (ceiling === remainingDaily) {
    return {
      ceilingMinor: ceiling,
      binding: "daily",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: `this number can take that much more today before the ${formatEgp(WALLET_CAP_MINOR.perDay / 100)} daily cap`,
      sentence: ceilingSentence(ceiling, `this number can take that much more today before the ${formatEgp(WALLET_CAP_MINOR.perDay / 100)} daily cap`),
      refusal: overCeilingSentence(ceiling, "you can ask for right now", `this number can take that much more today before the ${formatEgp(WALLET_CAP_MINOR.perDay / 100)} daily cap`),
    };
  }
  if (ceiling === remainingMonthly) {
    return {
      ceilingMinor: ceiling,
      binding: "monthly",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: `this number can take that much more this month before the ${formatEgp(WALLET_CAP_MINOR.perMonth / 100)} monthly cap`,
      sentence: ceilingSentence(ceiling, `this number can take that much more this month before the ${formatEgp(WALLET_CAP_MINOR.perMonth / 100)} monthly cap`),
      refusal: overCeilingSentence(ceiling, "you can ask for right now", `this number can take that much more this month before the ${formatEgp(WALLET_CAP_MINOR.perMonth / 100)} monthly cap`),
    };
  }
  return {
    ceilingMinor: ceiling,
    binding: "balance",
    minimumMinor: minimum,
    noun: "available",
    reason: null,
    sentence: ceilingSentence(ceiling, null),
    refusal: overCeilingSentence(ceiling, "available", null),
  };
};

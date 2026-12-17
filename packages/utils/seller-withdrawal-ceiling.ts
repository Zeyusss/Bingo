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
  /**
   * False when the caller did not supply the available figure. The ceiling is then zero because
   * nothing can be checked, not because the seller has nothing left - the two states print
   * different sentences, and a screen that says "you have nothing left" when it could not read the
   * balance is stating a fact about the seller's money that it does not have.
   */
  availableKnown: boolean;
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

/**
 * The hint and the refusal for a binding whose ceiling is a cap.
 *
 * A cap is not "more than" anything the seller can see: it is a number, the rest of which is
 * still theirs today. So these lines state the figure and then say what it is, rather than
 * negating a figure and naming the same bound twice. The old line read "More than the 600.00
 * EGP you can ask for right now: this number can take that much more today before the 60,000.00
 * EGP daily cap" - two clauses for one fact, and "that much more" asking the reader to work out
 * that it meant 600 at the moment they were told no.
 *
 * One rule covers all three caps: never print the same amount twice in one sentence. Two
 * different figures stay, because the second explains the first - "up to 600.00 EGP right now"
 * against "left of this account's 60,000.00 EGP daily cap". When the figure the seller can use
 * is the limit itself, the second figure says nothing the first has not, so the sentence names
 * the limit instead of restating it: "up to 60,000.00 EGP right now, which is this account's
 * per-request cap". That happens on the per-request cap always, and on the daily and monthly
 * caps when nothing has been paid against them yet.
 *
 * Used only by the cap bindings. Every other binding's noun is a different fact (the balance,
 * the channel's floor), and "More than the 1,000.00 available" is the plainest way to say that
 * one.
 */
const capLine = (
  verb: "withdraw" | "ask for",
  amountMinor: number,
  reason: string,
  capMinor: number,
  capLabel: string,
): string => {
  const figure = formatEgp(amountMinor / 100);
  // Compared as minor units, not as text: "600.00" is a substring of "60,000.00" and a string
  // search would collapse a line whose two figures both carry information.
  return amountMinor === capMinor
    ? `You can ${verb} up to ${figure} right now, which is this account's ${capLabel}.`
    : `You can ${verb} up to ${figure} right now: ${reason}.`;
};

const capHint = (amountMinor: number, reason: string, capMinor: number, capLabel: string): string =>
  capLine("withdraw", amountMinor, reason, capMinor, capLabel);

/**
 * The refusal for a cap binding, in the order a refusal reads in.
 *
 * A refusal says what went wrong before it says what is possible. The refusal used to reuse
 * capLine, the hint's builder, so it opened "You can ask for up to 600.00 right now: that is
 * what is left of this account's 60,000.00 EGP daily cap" - a permission sentence in an error
 * position, with the right figure and no rejection verb.
 *
 * "Would take you past" rather than "is more than": this function never sees what the seller
 * typed, only the ceiling and the cap. On a remainder the request may be well under the cap and
 * still over the remainder, so "that is more than this account's 60,000.00 EGP daily cap" would
 * be false on a money bound - a request for 12,000 is not more than 60,000. "Would take you
 * past" holds either way, and it holds when the ceiling is the whole cap too, since asking
 * exactly the cap is allowed and anything above it goes past.
 *
 * The cap figure is built from `capMinor` rather than from the hint's clause: that clause is a
 * fact about the remainder, and a refusal names the limit.
 */
const capRefusal = (amountMinor: number, capMinor: number, capLabel: string): string =>
  `That would take you past this account's ${formatEgp(capMinor / 100)} ${capLabel}. You can ask for up to ${formatEgp(amountMinor / 100)} right now.`;

/**
 * A reason clause turned into a sentence of its own.
 *
 * The per-request cap has no remainder to state - the whole cap is what a single request may
 * ask for, whatever is left of the day - so its refusal is the clause itself, with its first
 * letter raised. Composed from the same string the hint uses, so the two lines cannot quote
 * different numbers.
 */
const sentenceOf = (clause: string): string =>
  `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.`;

/**
 * What a field says when the balance could not be read, so no figure can be checked.
 *
 * Exported because the page prints it too: it printed a shortened version - "We could not read your
 * balance, so the amount cannot be checked." - while its own comment claimed "one fact has one
 * sentence wherever it is printed". Two sentences for one fact is the defect this module's
 * neighbours exist to remove, and the comment asserting the property was the tell.
 */
export const BALANCE_UNREADABLE_SENTENCE =
  "We could not read your available balance just now, so the amount cannot be checked. Nothing has been sent.";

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
  const availableKnown =
    typeof input.availableMinor === "number" && Number.isFinite(input.availableMinor);
  const available = availableKnown ? Math.max(0, Math.round(input.availableMinor as number)) : 0;
  if (!availableKnown) {
    // Nothing to check the amount against. Zero with `availableKnown: false` says exactly that:
    // the field cannot offer a figure, and neither sentence claims the wallet is empty.
    return {
      ceilingMinor: 0,
      availableKnown: false,
      binding: "balance",
      minimumMinor: 0,
      noun: "available",
      reason: null,
      sentence: BALANCE_UNREADABLE_SENTENCE,
      refusal:
        "Your available balance could not be read just now, so this request cannot be checked. Nothing has been sent.",
    };
  }
  if (!isPayoutIssuer(input.issuer)) {
    // Two states reach here and they are not the same sentence. A rail is chosen whose type is not
    // one of the seven the wallet rules price - `manual_bank_transfer` is the fallback that keeps a
    // shop payable on day one, and it is live by default - or nothing has been chosen at all.
    // `!isPayoutIssuer` collapses them, and the value does not: the page passes the selected
    // destination's type, so a chosen rail arrives as a non-empty string and nothing arrives as
    // null.
    const railChosen = typeof input.issuer === "string" && input.issuer.trim() !== "";
    if (railChosen) {
      // There is no floor and no cap to name on a rail the wallet rules do not price, so the
      // sentence states the ceiling and stops: it does not ask the seller to choose a channel that
      // is already in the picker above it, and it does not name a smallest payout the server does
      // not have. At zero it states no ceiling at all - a 0.00 offer over a disabled button is the
      // hole this arm was printing - and says instead why the button is disabled.
      return {
        ceilingMinor: available,
        availableKnown: true,
        // The balance binds this rail: the wallet rules price no cap for it, so there is no
        // channel rule for `binding` to name. Nothing reads this field except the page's cooling
        // check, which is why a wrong value here would not have printed anything - the same small
        // untruth as the 0.00 floor, and it belongs in the same arm.
        binding: "balance",
        minimumMinor: 0,
        noun: "available",
        reason: null,
        sentence:
          available > 0
            ? `You can withdraw up to ${formatEgp(available / 100)} right now.`
            : "You have 0.00 EGP available, so there is nothing to ask for yet.",
        refusal: overCeilingSentence(available, "available", null),
      };
    }
    // Nothing chosen, so there is no floor and no cap to check against - but the balance is still
    // a fact about the seller, and the page prints it beside the headline that sums the same
    // ledger. So the figure stands and the sentence says what is missing: the channel's rules,
    // which cannot be stated until the channel is.
    //
    // No control on the withdrawals page reaches this arm, and that is not a reason to remove it.
    // The picker always selects a live destination (`selected = destinationId ||
    // liveDestinations[0]?.id`), and with none the field that prints the sentence is suppressed, so
    // the page passes a string or nothing at all. `retiredDestinations` and `liveDestinations` are
    // the same list split by `isUnsupportedDestination` and its negation, and `destinationId` is
    // only written by the picker over live rows - so the one archive control whose handler does not
    // clear the selection can only be archiving a row the picker never offered. What keeps the arm
    // is the contract rather than a screen: a selection left unresolvable by a second tab, or by an
    // admin archiving the row under the seller, would arrive here as a null issuer after a refetch.
    // Its case in `tests/unit/manual-rail-ceiling-sentence.spec.tsx` calls the function directly for
    // that reason, and forcing `railChosen` true reds it.
    return {
      ceilingMinor: available,
      availableKnown: true,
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
      availableKnown: true,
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

  // The two cap sentences, built once and used by both lines of their branch. "this account",
  // not "this number": the module serves every rail, and a bank card is not a number.
  const dailyCapReason = `that is what is left of this account's ${formatEgp(WALLET_CAP_MINOR.perDay / 100)} daily cap`;
  const monthlyCapReason = `that is what is left of this account's ${formatEgp(WALLET_CAP_MINOR.perMonth / 100)} monthly cap`;
  const perRequestCap = `a wallet payout is capped at ${formatEgp(WALLET_CAP_MINOR.perTransaction / 100)} per request`;

  if (ceiling < minimum) {
    // Nothing can be asked for. The sentence names the figure that is short, because "you
    // have 3,000 available" over a channel whose floor is 112 and a cap of 0 is the kind of
    // half-truth that reads as a bug in the app.
    const capBound = ceiling < available;
    return {
      ceilingMinor: 0,
      availableKnown: true,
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
      availableKnown: true,
      binding: "transaction",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: perRequestCap,
      // The figure and the cap are the same number here, so the hint names the cap once.
      sentence: capHint(ceiling, perRequestCap, WALLET_CAP_MINOR.perTransaction, "per-request cap"),
      // No remainder to state: the cap is per request, so the refusal names it once and stops.
      refusal: sentenceOf(perRequestCap),
    };
  }
  if (ceiling === remainingDaily) {
    return {
      ceilingMinor: ceiling,
      availableKnown: true,
      binding: "daily",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: dailyCapReason,
      sentence: capHint(ceiling, dailyCapReason, WALLET_CAP_MINOR.perDay, "daily cap"),
      refusal: capRefusal(ceiling, WALLET_CAP_MINOR.perDay, "daily cap"),
    };
  }
  if (ceiling === remainingMonthly) {
    return {
      ceilingMinor: ceiling,
      availableKnown: true,
      binding: "monthly",
      minimumMinor: minimum,
      noun: "you can ask for right now",
      reason: monthlyCapReason,
      sentence: capHint(ceiling, monthlyCapReason, WALLET_CAP_MINOR.perMonth, "monthly cap"),
      refusal: capRefusal(ceiling, WALLET_CAP_MINOR.perMonth, "monthly cap"),
    };
  }
  return {
    ceilingMinor: ceiling,
    availableKnown: true,
    binding: "balance",
    minimumMinor: minimum,
    noun: "available",
    reason: null,
    sentence: ceilingSentence(ceiling, null),
    refusal: overCeilingSentence(ceiling, "available", null),
  };
};

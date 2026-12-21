// The buyer's money block: five lines and one sentence, decided from one window.
//
// The block used to be eleven sentences and a list of figures, each deciding for itself which
// column was the truth. Two of them could disagree about one payment on one screen - "Total Paid
// 500.00 EGP" over "The refund has been issued to your payment method" was photographed live on
// 12 Dec - and the cause was never a wrong sentence: it was that the label over a figure and the
// sentence beside it were chosen in different places from different inputs.
//
// So this module answers the whole block once, from the one value the page already derives -
// `refundViewOf`'s `RefundView` - and returns the lines and the sentence together. A caller that
// formats a label itself, or writes a second sentence about the same money, is the defect coming
// back through another consumer; the labels are exported here so a screen has nothing to spell.
//
// THE LINES, in this order and nothing else:
//
//   1. cost       "Total Paid:" or "Order total:", the order's total, and always the method.
//   2. returned   "Refunded", the settled figure - the money that actually moved.
//   3. owed       "Refund owed", the commitment less the settled figure, on the hand window only.
//   4. remaining  the order's money that has not come back, on a part refund, under a label
//                 chosen by what the row records as owed - see the paragraph below.
//   5. cash       what a cash-on-delivery buyer still hands the courier, in its own sentence.
//   6. the sentence, from the same case that produced the figures above it.
//
// WHY THAT ORDER: each line answers a different question - what it cost, what came back, what a
// person still owes, what has not come back, what the buyer still owes, what state the refund is
// in. Every contradiction found in this family was one line answering another line's question.
//
// THE LABEL ON THE REMAINDER, and why it is not the money state's. "Remaining" is retired. The
// docblock that defended it was right about the fact and wrong about the reading: it said nobody
// owes the remainder, and then put a word on it that a buyer who has just read "Refunded 200.00"
// reads as "and 300.00 is still to come". A label may only promise money the row records as owed,
// so the label is chosen from that record and from nothing else - not from the money state, and
// not from the arm's name:
//
//   - a commitment still outstanding - a cap a decision recorded, `refundedMinor` above what has
//     settled - says "Refund owed", or "Not yet back" where the money is with the provider rather
//     than a person;
//   - a live case says "Still with the shop", as it did before, because that is also the buyer's
//     answer to WHEN;
//   - no obligation recorded says "Still with the shop" too: true, and it cannot be read as money
//     promised back.
//
// The figure does not move with the word. `partly_refunded` is two situations that need opposite
// words - the buyer kept the rest of the goods, nothing owed; and a decision capped a refund that
// has only partly settled, the rest owed - and only the row's own figures can tell them apart, so
// the narrowing that drops the figure has to key on the obligation rather than on the arm or on
// whether a person is paying it.
//
// WHAT THE UNION MAKES UNREPRESENTABLE, because a rule that is only written down is a rule the
// next caller can break:
//
//   C1  a label saying owed over the settled figure. The settled figure only exists in the
//       `returned` case and the owed figure only in the `owed` case, so a line cannot wear the
//       other's label.
//   C2  "Refunded" beside a sentence saying the money could not be confirmed. Both come out of
//       one `switch` arm over one value, so there is no second place to choose either.
//   C3  one number under three labels four lines apart. Each figure is produced by the case that
//       names it, and a case produces at most one of each.
//   C4  the amountless arm where a sentence stood in the figure's row. A line always carries a
//       value; the sentence is a separate field and never occupies a line.
//   C5  the settled, refunded order that never said how it was paid. The cost line names the
//       method in every case, including the ones where no other line prints.
//
// EXHAUSTIVE AT THE TYPE LEVEL. The switch ends in `assertNever(view)` and never in a `default:`
// that returns something. A seventh kind added to `RefundView` reds the build here rather than
// printing nothing at the buyer's order page.
//
// THE RULE FOR WHAT PRINTS, in the words the reviewer used when this block got it wrong once:
//
//   print what the row records; suppress what the block derives from a figure the row cannot
//   confirm; say in words what neither can state.
//
// The middle clause is the one that is easy to get backwards. "Unverified" says the REMAINDER cannot
// be confirmed - it does not say the settled figure never moved, so suppressing that figure tells the
// buyer less than the row knows. What is suppressed there is the derived remainder, not the recorded
// money. The third clause is what a removed label leaves behind: a label can be answering "when" or
// "who" rather than "how much", and deleting it without checking leaves that question with no answer
// anywhere on the page.
//
// WHAT THIS MODULE READS, and what it deliberately does not. The window and every figure come
// from the order row - `refundStatus`, `refundedMinor` (the commitment), `refundSettledMinor`
// (the money that moved), `total` - because those are the columns the writers maintain and the
// ones `refundViewOf` itself was built from. The one fold field it reads is `moneyState`, and
// only to keep a null commitment from printing as a zero (see `owedLines`). Nothing here reads a
// refund figure off the projection: a line that could only be built that way is a change to the
// fold, not a fallback in a screen.

import { formatEgp } from "./currency";
import { orderTotalLabel, type OrderTotalLabel } from "./order-total-label";
import { CASE_STATES_WITH_SHOP, paymentMethodWordOf } from "./payment-copy";
import { isHandPayoutStatus } from "./refund-copy";
import type { RefundView } from "./refund-status";

/**
 * The words this block puts on a line, in one place.
 *
 * `Total Paid:` and `Order total:` are not here: that rule is `orderTotalLabel`'s and it is the
 * same rule the admin and seller consoles read, so a copy of the two labels here would be the
 * second producer this module exists to remove.
 */
export const BUYER_MONEY_LABEL = {
  returned: "Refunded",
  owed: "Refund owed",
  /**
   * The order's money that has not come back, where both figures are recorded and the row can be
   * read: the buyer's direct answer to "how much is coming back", so they do not have to subtract.
   *
   * Only when no owed line prints. The two answer one question with two quantities - the commitment
   * less what moved, and the order less what moved - and printing both is the "one number under
   * three labels" shape this block exists to remove, with two numbers instead of one.
   *
   * This word is for the row that records a debt the provider still holds: a cap that has only
   * partly settled, with the rest to come back through the payment method rather than from a
   * person. The row records the obligation, so the word may name it.
   */
  notYetBack: "Not yet back",
  /**
   * The order's money that has not come back where the row records no obligation to return it, and
   * on a row a live case is holding. It answers "where" - and, on a case, "when" - which no
   * arithmetic can; what it never does is promise the money is on its way, which is the reading
   * "Remaining" invited.
   */
  remainingWithShop: "Still with the shop",
  /**
   * The value a hand-payout line carries when nobody has priced the commitment.
   *
   * Not a figure, and deliberately not a zero: a row whose commitment is absent is money nobody
   * has priced, while "Refund owed 0.00 EGP" reads as money that is settled. Those are opposite
   * statements about the same row, and the second one is the one a buyer acts on.
   */
  unpriced: "amount not priced",
} as const;

/**
 * One line of the block.
 *
 * `cost` carries the method beside the figure, because the question "what did I pay" and "how did
 * I pay it" are one line on a receipt and this block is the only place the buyer sees either.
 *
 * `cash` carries a sentence rather than a label and a figure: the words change with the parcel
 * ("You'll pay the courier X when it arrives" before it arrives, "the payment has not been
 * recorded as collected" after), and a fixed label over a sentence that already names the courier
 * would print the same fact twice.
 */
export type BuyerMoneyLine =
  | { kind: "cost"; label: OrderTotalLabel; value: string; method: string | null }
  | { kind: "returned"; label: typeof BUYER_MONEY_LABEL.returned; value: string }
  | { kind: "owed"; label: typeof BUYER_MONEY_LABEL.owed; value: string }
  | {
      kind: "remaining";
      label:
        | typeof BUYER_MONEY_LABEL.remainingWithShop
        | typeof BUYER_MONEY_LABEL.owed
        | typeof BUYER_MONEY_LABEL.notYetBack;
      value: string;
    }
  | { kind: "cash"; sentence: string };

export type BuyerMoneyBlock = {
  /** In print order. */
  lines: BuyerMoneyLine[];
  /**
   * The one sentence about the refund state, or null when there is nothing to say.
   *
   * Null is not a fallback: it is the `silent` case's whole answer, and the page renders no
   * paragraph rather than an empty one.
   */
  sentence: string | null;
  /**
   * The waiting window under a partial refund, when the view carries one, or null.
   *
   * Not a second sentence about the money: it says when a card refund shows on a statement, which
   * is a fact about the rail rather than about the state, and it is the same string the refund
   * copy module already writes for it. A hand payout carries none, because no statement will ever
   * show one.
   */
  note: string | null;
};

/**
 * The row the block reads.
 *
 * Every field is a column on the buyer's own payload. `paid` is the caller's answer to "did this
 * order ever take money", which the two consoles derive from different places - the page from the
 * fold when the order has a log, from the status column when it does not - so it is passed in
 * rather than guessed here; what is shared is the rule about what a refund fact does to the label.
 */
export type BuyerMoneyRow = {
  total?: number | null;
  paymentMethod?: string | null;
  refundStatus?: string | null;
  /** The commitment: what a decision or a hand payout put on the order. */
  refundedMinor?: number | null;
  /** The money that actually moved. */
  refundSettledMinor?: number | null;
  /** The fold's money state, read for the unpriced-commitment rule only. */
  moneyState?: string | null;
  /** The buyer's case state, when one exists: it decides whether a remainder says who holds it. */
  caseState?: string | null;
  paid: boolean;
  /** What a cash-on-delivery buyer still hands over, from `cashOwedLineFor`, when anything. */
  cashOwed?: string | null;
};

/** A figure in minor units, or null when the row does not carry one. */
const minorOf = (value: number | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const minor = Math.round(Number(value));
  return Number.isFinite(minor) ? minor : null;
};

/**
 * The compiler's own answer to "is this switch exhaustive".
 *
 * Typed `never`, so a kind added to `RefundView` makes this call an error at the one place that
 * claims to have covered every kind.
 */
const assertNever = (value: never): never => {
  throw new Error(`Unhandled refund view kind: ${JSON.stringify(value)}`);
};

export const buyerMoneyBlockOf = (row: BuyerMoneyRow, view: RefundView): BuyerMoneyBlock => {
  const cost: BuyerMoneyLine = {
    kind: "cost",
    label: orderTotalLabel(row, row.paid),
    value: formatEgp(row.total),
    method: paymentMethodWordOf(row.paymentMethod),
  };

  const settledMinor = minorOf(row.refundSettledMinor);
  const committedMinor = minorOf(row.refundedMinor);

  /** Line 2: only the money that actually moved, and only when a figure says any did. */
  const returnedLines = (minor: number | null): BuyerMoneyLine[] =>
    minor !== null && minor > 0
      ? [{ kind: "returned", label: BUYER_MONEY_LABEL.returned, value: formatEgp(minor / 100) }]
      : [];

  /**
   * Line 3: the commitment less the money that moved, on the window where a person pays it back.
   *
   * The window is the row's own `refundStatus`, read through the copy module's hand-payout list
   * rather than a list kept here - a state added to that family reaches this line without an edit.
   * The fold cannot answer it: a hand payout and a provider refund both fold to `refund_pending`,
   * which is why the column, not the log, is what decides this line.
   *
   * A null commitment is not a zero commitment. The one shape that reaches here with no figure is
   * a hand payout on a row the fold still reads `refund_pending`: nobody has priced what is owed,
   * and the line says so in words rather than printing a zero that reads as settled. On any other
   * state a null commitment prints no line at all - the sentence below already says the money is
   * owed, and inventing a figure for it is the defect this rule exists to prevent.
   */
  const owedLines = (): BuyerMoneyLine[] => {
    if (!isHandPayoutStatus(row.refundStatus)) return [];
    if (committedMinor === null) {
      return row.moneyState === "refund_pending"
        ? [{ kind: "owed", label: BUYER_MONEY_LABEL.owed, value: BUYER_MONEY_LABEL.unpriced }]
        : [];
    }
    const outstanding = committedMinor - (settledMinor ?? 0);
    return outstanding > 0
      ? [{ kind: "owed", label: BUYER_MONEY_LABEL.owed, value: formatEgp(outstanding / 100) }]
      : [];
  };

  /**
   * The order's money that has not come back, when the row records both figures and can be read.
   *
   * Suppressed on an unverified row: there the remainder is exactly the quantity the provider could
   * not answer about, and the sentence says so. Suppressed whenever an owed line printed, because
   * the two answer one question with two different quantities.
   */
  const remainingLines = (
    settled: number | null,
    readable: boolean,
    onlyWhenOwed = false,
  ): BuyerMoneyLine[] => {
    if (!readable) return [];
    const totalMinor = minorOf(row.total === null || row.total === undefined ? null : Math.round(Number(row.total) * 100));
    if (totalMinor === null || totalMinor <= 0) return [];
    if (settled === null || settled <= 0 || settled >= totalMinor) return [];
    // What the row records as OWED decides the word. A commitment above what has settled is a debt
    // the row carries, whether a decision capped it or a payout left it; a person pays those back by
    // hand, and the provider holds the rest. With no such record there is no obligation, and the
    // only true word is where the money is.
    const caseOpen = row.caseState != null && CASE_STATES_WITH_SHOP.includes(String(row.caseState));
    const obligationOutstanding = committedMinor !== null && committedMinor > settled;
    // A status row adds this line only for a debt the row records: without one, the sentence and
    // the returned figure have already said what there is to say, and the arithmetic would be the
    // old "Remaining over money nobody owes" wearing a word that promises nothing.
    if (onlyWhenOwed && !obligationOutstanding) return [];
    const owedWord = isHandPayoutStatus(row.refundStatus)
      ? BUYER_MONEY_LABEL.owed
      : BUYER_MONEY_LABEL.notYetBack;
    const label = caseOpen
      ? BUYER_MONEY_LABEL.remainingWithShop
      : obligationOutstanding
        ? owedWord
        : BUYER_MONEY_LABEL.remainingWithShop;
    return [
      {
        kind: "remaining",
        label,
        value: formatEgp((totalMinor - settled) / 100),
      },
    ];
  };

  /** Line 4: the cash a delivery buyer still hands over, on the one arm it can print. */
  const cashLines = (): BuyerMoneyLine[] =>
    row.cashOwed ? [{ kind: "cash", sentence: row.cashOwed }] : [];

  // One switch, one answer. Every arm returns the lines and the sentence together, so the words
  // and the figures under them cannot be chosen in two places.
  switch (view.kind) {
    case "silent":
      // Nothing to say about a refund: the cost line, and the cash line when the buyer still owes
      // the courier. A cash order lands here by construction - `refundViewOf` answers `silent` for
      // one before it reads any status, because nothing went through the platform.
      return { lines: [cost, ...cashLines()], sentence: null, note: null };

    case "refused":
      // A case decided no refund is due. No figure line: nothing moved, and the refusal is the
      // whole answer.
      return { lines: [cost], sentence: view.line, note: null };

    case "failed":
      // The automatic refund did not go through and the row carries no state of its own. The
      // failure sentence is the answer; a figure here would name money nobody has moved.
      return { lines: [cost], sentence: view.line, note: null };

    case "settled": {
      // The whole payment came back. Line 2 is the row's settled figure; a settled view with no
      // figure is a record that says the money is back without saying how much, and the sentence
      // is the only thing that can describe it.
      return { lines: [cost, ...returnedLines(settledMinor)], sentence: view.line, note: null };
    }

    case "partial": {
      // The one kind that carries both figures: what came back (`amount`) and, where a person
      // still owes the rest, what is left of the commitment.
      //
      // The sentence is the view's own line where it wrote one, and its state form otherwise. The
      // hand-payout arm writes a line that names what came back, what the order total was and that
      // the rest of it is still owed - which is the only place the outstanding amount can appear
      // when the row carries no commitment to price it from - and the ordinary card arm writes no
      // line at all, because its figures are on the lines above. That is the split the two fields
      // already make, used rather than re-decided here.
      const amountMinor = Math.round(Number(view.amount) * 100);
      const owed = owedLines();
      return {
        lines: [
          cost,
          ...returnedLines(amountMinor),
          ...owed,
          // A partial is a readable row by construction: it is built from a settled figure and a
          // status that does not contradict it. The remainder prints only when no owed line did.
          ...(owed.length > 0 ? [] : remainingLines(amountMinor, true)),
        ],
        sentence: view.line ?? view.stateLine,
        note: view.note,
      };
    }

    case "status": {
      // A refund described by its state rather than by a figure. `stateLine` is the same fact as
      // a state, written for a surface that prints the figures itself - which is this one; the
      // plain `line` is the fallback for the arms that carry no state form.
      //
      // Two of the statuses say the money is back, and on those the settled column is line 2. This
      // is the shape a fold produces for a whole refund: the fold's `refunded` reads back as the
      // status `refunded`, so the settled kind is reached only by a row with no log at all, and a
      // block that printed "Refunded" only there would leave every order the service serves with
      // its figure missing. The two words are the copy module's own list of states whose sentence
      // says the money came back, so this cannot claim money returned on a state that does not.
      // The recorded figure prints on every status, not only the two whose words say the money is
      // back: "unverified" is a statement about the remainder, not about money that already moved.
      // What is suppressed on those rows is the derived remainder, below.
      const owed = owedLines();
      // The remainder prints here too, and the reason it used to be held back is the reason it now
      // can: the subtraction is the buyer's answer to "how much is not back" wherever the row
      // records both figures, and the label no longer promises a return nobody recorded. The old
      // block printed it as "Remaining" over money the buyer owed nobody - the goods they kept -
      // which is a label problem, not a figure problem. What still holds it back is the row the
      // provider could not be read for: there the remainder is exactly the quantity nobody can
      // confirm, and the sentence above says so.
      const readable = String(view.status) !== "unverified";
      return {
        lines: [
          cost,
          ...returnedLines(settledMinor),
          ...owed,
          ...(owed.length > 0 ? [] : remainingLines(settledMinor, readable, true)),
        ],
        // The view's own line, always: on the status arms it is required, and the hand-over-partial
        // arm is where it names what came back and what the rest of the order is - the one place
        // the outstanding amount appears when the row carries no commitment to price it from.
        // `stateLine` is the fallback for a caller that has only the state form; nothing here does.
        sentence: view.line,
        note: null,
      };
    }

  }

  // Not a `default:` arm that returns something: this line is reached only when every kind above
  // has been handled, so `view` is `never` here and a seventh kind reds the build at this call.
  return assertNever(view);
};

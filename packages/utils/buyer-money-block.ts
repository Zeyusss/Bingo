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
// THE REMAINDER, and why "Remaining" is retired. The docblock that defended it was right about the
// fact and wrong about the reading: it said nobody owes the remainder, and then put a word on it
// that a buyer who has just read "Refunded 200.00" reads as "and 300.00 is still to come". So the
// line prints only for a debt the row records - `refundedMinor` above the settled figure - and both
// arms judge that the same way, because `partly_refunded` covers two situations that need opposite
// words: the buyer kept the rest of the goods (nothing owed) and a decision capped a refund that has
// only partly settled (the rest owed). Only the row's own figures can tell them apart.
//
// THE FIGURE FOLLOWS THE WORD, and that is the correction this rule needed most:
//
//   - a debt under a case with no decision yet (`open`, `awaiting_seller`) says "Still with the
//     shop", and the figure is the order's remainder - the word promises nothing, so the extra
//     money the buyer kept cannot be read as owed;
//   - a debt with no case, or one that is `decided` or `closed`, says "Refund owed" - or "Not yet
//     back" where the provider holds it - and the figure is the DEBT: `refundedMinor` less what has
//     settled. A word that promises money may only print the money the row records as owed, and the
//     order's remainder is not that quantity: on a 400.00 cap over 150.00 settled it is 350.00, of
//     which 100.00 is the goods the buyer kept. That 100.00 is the one figure here a buyer would
//     hold the shop to.
//
// `decided` reads the owed word, and the tree says why twice: the page maps `decided` and `closed`
// to one sentence ("A decision has been made."), so the two cannot print two different money words,
// and `case-status.ts` describes `decided` as "a decision is recorded; the money has been dealt with
// or is owed". `closed` is not a case this build names, so it already takes the owed word.
//
// ONE PLACE THE CASE IS BYPASSED, deliberately: on a hand-payout row the owed line (line 3) fires
// before any case is consulted, so `manual_pending` under an OPEN case prints "Refund owed" with the
// debt. A person has already been told to send that money and the case may be about something else,
// so the debt is the answer that cannot mislead; `order-page-outstanding-figure.spec.tsx` pins it.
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
import { stateOf } from "./refund-in-flight";
import { MONEY_BACK_STATES } from "./refund-status";
import type { RefundView } from "./refund-status";

/**
 * The words this block puts on a line, in one place.
 *
 * `Total Paid:` and `Order total:` are not here: that rule is `orderTotalLabel`'s and it is the
 * same rule the admin and seller consoles read, so a copy of the two labels here would be the
 * second producer this module exists to remove.
 */
/**
 * The case states that leave the money question open: a case exists and no decision is recorded.
 *
 * Derived from the shared list rather than retyped, so a status added to the case model has to be
 * decided here instead of joining either word by default. `closed` is already off that list, and
 * `decided` is taken off here: a decision is what turns the remainder from "where it is" into "what
 * is owed", and the page describes `decided` and `closed` with one sentence.
 */
const CASE_STATES_WITHOUT_A_DECISION: readonly string[] = CASE_STATES_WITH_SHOP.filter(
  (status) => status !== "decided",
);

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
 * Which refund state is in force, when the order's own column and the buyer's case disagree.
 *
 * Two records describe the same money and they can say different things: a card order can read
 * `refunded` on its column while the case that took it over says a person still has to send it. A
 * named precedence rule rather than a merge - **a hand-payout state on the case wins, otherwise the
 * order's column, otherwise the case's** - because a hand payout is the one state the order's column
 * cannot be trusted about: the order is closed out as refunded the moment a person is asked to pay
 * it, and only the case knows the money has not gone.
 *
 * Both readers take this one value - the sentence layer (`refundViewOf`) and the money block - so the
 * words above the figures and the figures themselves cannot be decided from two different records.
 * That is the whole point of naming it once: the block used to fall back to the case on its own,
 * which fixed the figure while the sentence above it still said the refund was complete.
 */
export const refundStatusInForce = (
  orderStatus: string | null | undefined,
  caseRefundStatus: string | null | undefined,
): string | null => {
  const fromCase = stateOf(caseRefundStatus);
  const fromOrder = stateOf(orderStatus);
  if (isHandPayoutStatus(fromCase)) return fromCase;
  // `||`, not `??`: `stateOf` answers "" for a column that holds nothing, and "" is not nullish, so a
  // nullish chain would stop at the empty string and never reach the case - the third clause of the
  // rule this function documents would be dead code, reachable only by a caller that passed `null`
  // where `stateOf` had already been asked. Nothing printed wrong while it was, because the block
  // asks this value through `isHandPayoutStatus` and every hand state is caught by the first clause;
  // an exported rule that does not implement its own docblock is still the wrong rule to hand the
  // next reader.
  return fromOrder || fromCase || null;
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
  /**
   * The case's own refund state: the other record of the same money.
   *
   * The block asks one question - which refund state is in force - and the other fields cannot answer
   * it on a card order whose column is blank while the case carries the state. The answer is
   * `refundStatusInForce`'s, not a fallback chosen here: a hand-payout state on the case wins over
   * the order's column, because the column is closed out as `refunded` the moment a case takes the
   * money over and only the case knows the money has not gone. Everything else is the column's, then
   * the case's. Read the rule; do not re-derive a precedence beside it.
   */
  caseRefundStatus?: string | null;
  /**
   * The order's own refund column, when the caller also passes a state in force.
   *
   * `refundStatus` above is the value `refundStatusInForce` answered - the caller decides precedence
   * once and both readers take it. The disagreement this block suppresses a figure on is between the
   * two *records*, so it needs the order's column too, and a block that read the disagreement off
   * `refundStatus` read the resolved value and saw no disagreement at all. Absent, it falls back to
   * `refundStatus`, which is what every caller that passes one record means.
   */
  orderRefundStatus?: string | null;
  paid: boolean;
  /** What a cash-on-delivery buyer still hands over, from `cashOwedLineFor`, when anything. */
  cashOwed?: string | null;
  /**
   * Whether the order carries the unattributable-refund mark, from `refundUnattributedOf` - both
   * homes, not the column alone.
   *
   * A boolean rather than the stamp, because this block asks one question about it: does the page
   * have to say that money moved and no amount was recorded. The rule that decides it lives in
   * `refundUnattributedOf` and is not re-derived here; the caller passes its answer.
   */
  refundUnattributed?: boolean;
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

/**
 * What the page says when the order carries the unattributable-refund mark and nothing else.
 *
 * The operator's sentence is the same fact - "A refund was recorded on this order without an amount,
 * so how much came back is not recorded here" - and this is it in the buyer's voice, where the one
 * word that changes is `recorded` to `shown`: the row cannot record the amount and this page cannot
 * show it. It says what was recorded, not what will happen, so it is true whether the money is
 * still coming or has already arrived, and it carries no timeframe and no promise for the same
 * reason. A later edit that adds either would be a claim neither the row nor the fold can support.
 */
const UNATTRIBUTED_REFUND_SENTENCE =
  "A refund was recorded on this order without an amount, so how much came back is not shown here.";

/**
 * A figure the page can stand behind, or the app's own words for one it cannot.
 *
 * "Can I print this figure" is a presentation question and this block is where the figure is
 * printed, so the rule lives here rather than in `currency`, which keeps the conversion.
 *
 * Three facts, three answers:
 *   absent      the row carries nothing - the dash, the app's word for "there is nothing here". A
 *               figure that was never set is not a figure that could not be read, and the sentence
 *               would tell a buyer we failed to read a total the row does not carry.
 *   unreadable  the figure exists and its cents are not real: `Number.isSafeInteger(Math.round(
 *               amount * 100))` is false once a double can no longer hold the piastre, so a total one
 *               piastre off would print as its neighbour. 1e308 is the filed case - the formatter
 *               would print all 309 digits of it.
 *   exact       everything else, including a legitimate seven-figure total. The guard is on the
 *               figure being formattable, not on the total being large.
 *
 * The dash is written here rather than imported because the order-page specs mock this module's
 * dependency with a partial factory, which exposes exactly what it lists; a name imported from
 * `currency` is undefined under those mocks. `buyer-money-block.spec.ts` pins the character against
 * `MISSING_AMOUNT`, so the two cannot drift.
 */
const MISSING_FIGURE = "\u2014";

// No "just now": the test that reaches this is a pure test of the stored value, so there is no
// transient case behind it, and waiting would never produce the figure.
const UNREADABLE_FIGURE = "We could not read this figure.";

const figure = (value: number | string | null | undefined): string => {
  if (value === null || value === undefined || value === "") return MISSING_FIGURE;
  const amount = Number(value);
  if (!Number.isFinite(amount) || !Number.isSafeInteger(Math.round(amount * 100))) {
    return UNREADABLE_FIGURE;
  }
  return formatEgp(value);
};

export const buyerMoneyBlockOf = (row: BuyerMoneyRow, view: RefundView): BuyerMoneyBlock => {
  const cost: BuyerMoneyLine = {
    kind: "cost",
    label: orderTotalLabel(row, row.paid),
    value: figure(row.total),
    method: paymentMethodWordOf(row.paymentMethod),
  };

  const settledMinor = minorOf(row.refundSettledMinor);
  const committedMinor = minorOf(row.refundedMinor);

  /**
   * The refund state in force: the order's own column, or the case's when the order carries none.
   *
   * One value, read by both arms that ask whether a person is paying this back. Before it existed,
   * a card order whose refund state lived on the case took the other arm and printed "Not yet back"
   * over a figure the case had already priced - the same contradiction the block exists to stop,
   * arriving through the one input it did not carry.
   */
  const inForce = refundStatusInForce(row.refundStatus, row.caseRefundStatus);
  /**
   * The two records disagree when the order's column says the money is back and the case says a
   * person still owes it. On that row the recorded figure is a settlement of the *order*, not of the
   * buyer's money: printing "Refunded 500.00 EGP" beside a sentence saying a person will send it is
   * the contradiction this block exists to stop, so the figure is suppressed and the sentence is
   * the answer.
   */
  const caseSaysOwed = isHandPayoutStatus(row.caseRefundStatus);
  // `orderRefundStatus` absent means the caller passed one record, and that record is the order's.
  // Present-but-null means the caller resolved precedence and the order's column carries nothing -
  // there is no second record to disagree with, so nothing is suppressed.
  const orderSaysBack = (MONEY_BACK_STATES as readonly string[]).includes(
    String(stateOf(row.orderRefundStatus === undefined ? row.refundStatus : row.orderRefundStatus)),
  );
  const settlementIsTheOrdersNotTheBuyers = caseSaysOwed && orderSaysBack;

  /** Line 2: only the money that actually moved, and only when a figure says any did. */
  const returnedLines = (minor: number | null): BuyerMoneyLine[] =>
    !settlementIsTheOrdersNotTheBuyers && minor !== null && minor > 0
      ? [{ kind: "returned", label: BUYER_MONEY_LABEL.returned, value: figure(minor / 100) }]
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
    if (!isHandPayoutStatus(inForce)) return [];
    if (committedMinor === null) {
      // The fold's hand window is the same fact said from the log: a row whose commitment named
      // `manual_pending` owes money nobody has priced yet, and it must say so in words rather than
      // print nothing. `refund_pending` stays in the test for the row the column carries before
      // any event names the new window.
      return row.moneyState === "refund_pending" || row.moneyState === "manual_pending"
        ? [{ kind: "owed", label: BUYER_MONEY_LABEL.owed, value: BUYER_MONEY_LABEL.unpriced }]
        : [];
    }
    const outstanding = committedMinor - (settledMinor ?? 0);
    return outstanding > 0
      ? [{ kind: "owed", label: BUYER_MONEY_LABEL.owed, value: figure(outstanding / 100) }]
      : [];
  };

  /**
   * The order's money that has not come back, when the row records both figures and can be read.
   *
   * Suppressed on an unverified row: there the remainder is exactly the quantity the provider could
   * not answer about, and the sentence says so. Suppressed whenever an owed line printed, because
   * the two answer one question with two different quantities.
   */
  const remainingLines = (settled: number | null, readable: boolean): BuyerMoneyLine[] => {
    if (!readable) return [];
    const totalMinor = minorOf(row.total === null || row.total === undefined ? null : Math.round(Number(row.total) * 100));
    if (totalMinor === null || totalMinor <= 0) return [];
    if (settled === null || settled <= 0 || settled >= totalMinor) return [];
    // Only a debt the row records prints at all. `partly_refunded` is two situations - goods kept,
    // nothing owed; and a cap that has only partly settled, the rest owed - and the arithmetic alone
    // cannot tell them apart, so the obligation decides whether this line exists on either arm.
    if (committedMinor === null || committedMinor <= settled) return [];
    const caseUndecided =
      row.caseState != null && CASE_STATES_WITHOUT_A_DECISION.includes(String(row.caseState));
    // The figure follows the word. Under a case with no decision the word promises nothing, so the
    // order's remainder is the honest figure; with no case, or a decided or closed one, the word
    // names the debt and the figure is the debt.
    if (caseUndecided) {
      return [
        {
          kind: "remaining",
          label: BUYER_MONEY_LABEL.remainingWithShop,
          value: figure((totalMinor - settled) / 100),
        },
      ];
    }
    const owedWord = isHandPayoutStatus(inForce)
      ? BUYER_MONEY_LABEL.owed
      : BUYER_MONEY_LABEL.notYetBack;
    return [
      {
        kind: "remaining",
        label: owedWord,
        value: figure((committedMinor - settled) / 100),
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
      // The silent arm is where the mark used to disappear: a row that carries it has no refund
      // state to say it in, so the block said nothing about it and the buyer's page printed nothing
      // from either home. The sentence fills this arm only, never one that already wrote its own,
      // because a second sentence about one sum is how a buyer gets told two things at once.
      return {
        lines: [cost, ...cashLines()],
        sentence: row.refundUnattributed ? UNATTRIBUTED_REFUND_SENTENCE : null,
        note: null,
      };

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
      // The remainder prints on this arm on the same rule the partial arm uses - a debt the row
      // records - so the two arms cannot disagree about the same economics. What still holds it back
      // is the row the provider could not be read for: there the remainder is exactly the quantity
      // nobody can confirm, and the sentence above says so.
      const readable = String(view.status) !== "unverified";
      return {
        lines: [
          cost,
          ...returnedLines(settledMinor),
          ...owed,
          ...(owed.length > 0 ? [] : remainingLines(settledMinor, readable)),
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

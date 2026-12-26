/**
 * The refund column's vocabulary, and the two ledger entry names it is read beside - nothing else.
 *
 * This module has no imports on purpose. It is the one place the status list is written, and the
 * consumers that are *scripts* - the deploy and repair commands a person runs by hand at the moment
 * they matter - reach it through `seller-reversal-inventory.ts`. A script that pulls in
 * `refund-status.ts` inherits its `@packages/*` aliases, ts-node resolves none of them without a
 * loader flag, and the documented `npx ts-node scripts/...` command then fails in exactly the
 * situation the script exists for. Keeping the list leaf-shaped is what lets that command stay what
 * its own header says it is.
 */

/**
 * Every status the refund column can hold, named once.
 *
 * `refundStatusOf` in `refund-status.ts` reads this for its membership test, and the
 * seller-reversal inventory reads the derived set below. Before it was extracted, the inventory
 * carried its own six strings and the two it left out were `refunded` and `disputed` - the second
 * written by the chargeback path and kept for good on a lost chargeback, so a disputed order with a
 * refunded commitment was priced as a partial refund.
 */
export const KNOWN_REFUND_STATES: readonly (string | null | undefined)[] = [
  "refunded",
  "pending",
  // The provider could not be read. Listed here for the reason `refund-status.ts` exists: a status
  // outside this list falls through the page's refund chain and the buyer reads "Paid" with no
  // refund line at all, which is worse than any wording. It is a state, so it gets a sentence.
  "unverified",
  "manual",
  "manual_pending",
  "manual_settled",
  "failed",
  "disputed",
];

/** The statuses whose sentence says the money is back. */
export const MONEY_BACK_STATES: readonly string[] = ["refunded", "manual_settled"];

/**
 * The known states that do not say the money is back - the states a refund can be sitting in.
 *
 * Derived rather than written out, so a state added to the list above is in this set unless it is
 * one of the money-back states.
 *
 * **`manual_settled` is out of the inventory's population because of that subtraction, and it is a
 * decision rather than an omission.** Its sentence says the money came back, so an order carrying
 * it is not a refund waiting to be reversed by this count, whatever figure sits beside it. The
 * consequence is real and is named here because this is the place the set is chosen: a
 * `manual_settled` order whose wallet never received the reversal is not looked at by this
 * inventory. Nothing writes `manual_settled` to the orders collection today - the three writes are
 * on `order_cases` - so the gap is latent; if that changes, this set is where the decision has to
 * be reopened, and `MONEY_BACK_STATES` beside it is the reason it is not a one-word change.
 *
 * `disputed` is the opposite case and is included: it is written by the chargeback path and kept for
 * good on a lost chargeback.
 */
export const REFUND_STATES_NOT_MONEY_BACK: readonly string[] = KNOWN_REFUND_STATES.filter(
  (state): state is string => typeof state === "string" && !MONEY_BACK_STATES.includes(state),
);

/**
 * The two ledger entry names this vocabulary is read beside, so a reader that asks "is this row an
 * earning or a reversal" does not invent its own words.
 *
 * They are the values of `SELLER_ENTRY` in `seller-ledger.ts` (`earning: "sale_earning"`,
 * `reversal: "sale_reversal"`), which cannot be imported here - that module has four imports of its
 * own, and this one exists to have none so the CLI's chain carries no `@packages/*` alias. The copy
 * is therefore deliberate and it is held in place from both ends: `seller-reversal-inventory.spec.ts`
 * asserts these equal `SELLER_ENTRY`'s values, and one of its cases builds its ledger row from
 * `SELLER_ENTRY.earning` rather than from anything in this file.
 */
export const SELLER_LEDGER_ENTRY_NAMES = {
  earning: "sale_earning",
  reversal: "sale_reversal",
} as const;

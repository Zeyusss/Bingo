// What a money screen tells a person when we cannot do what they asked.
//
// A seller has never seen a ledger, a row, a request id, a session id or a write lock, and a
// sentence built out of those words reads as a machine talking rather than as an answer. It
// also fails the person on the thing they came for: what happened, what did not change, and
// what they can do next.
//
// The sentences this module holds are written here, once, in those three parts:
//
//  1. what happened, in the person's terms - and where our data is the problem, said so
//     without making it theirs;
//  2. what did not change, whenever anything did not - "nothing was requested", "nothing was
//     charged", "nothing was changed" - because that is the half that stops somebody
//     retrying in a panic;
//  3. what they can do next, and only what is true: nothing here points at a support route
//     that does not exist, promises a person, or offers a retry that cannot work.
//
// `money-refusal-copy.spec.ts` holds the words to that: the exact sentence at every site in its
// table, and a ban on the vocabulary above across the set, so a sentence added here cannot be
// written in our objects' names without the case naming it.
//
// What this does not claim: the five files that send these still carry literal refusals of
// their own, and this module is not yet the only place a money-screen refusal is written. The
// check covers the sentences below. A scan of the whole surface is its own row.
export const MONEY_REFUSALS = {
  /**
   * The shop's payment history cannot be read in full, so the figure a seller may ask for
   * cannot be quoted. A retry cannot fix it: the rows need repairing, which is ours to do,
   * and the sentence says so instead of sending the seller back into the same refusal.
   */
  historyUnreadable:
    "We cannot work out how much you can ask for right now: part of this shop's payment history cannot be read yet, and we will not quote a figure we cannot stand behind. Nothing was requested and nothing was changed. This is ours to repair, and the amount will be available once it is.",
  /**
   * The checkout being acted on was started by a different account - or by nobody signed in.
   * "From this page" is the claim that holds at every site: the verification route reads a
   * payment rather than making one, and it may not say a charge did not happen.
   */
  checkoutOtherAccount:
    "This checkout was started from a different account, so it cannot be used here. Nothing was charged from this page. Sign in with the account you started it with.",
  /**
   * The request repeats an earlier one from this shop with a different amount or destination,
   * so it is refused rather than swallowed as a retry. This is the arm a seller can reach with
   * an id they already used: the read before the write catches it, and the commit answers the
   * same way when the row is this shop's own.
   */
  requestRepeatsAnother:
    "This did not go through: it repeats an earlier withdrawal you asked for, but with a different amount or destination. Nothing new was created and nothing was changed. Start the request again from this page.",
  /**
   * Another shop's request is holding the id this one sent, so nothing was created and nothing
   * was changed: the commit's transaction writes nothing on a duplicate key, and the route only
   * reads before it. They cannot act on the cause and do not need it - the page mints a fresh id
   * per submit, so starting again works. Said without the earlier-withdrawal claim
   * `requestRepeatsAnother` makes, which would be false here: there is no earlier withdrawal of
   * theirs.
   */
  requestKeyHeldElsewhere:
    "This request was not created and nothing was changed. Start it again from this page.",
  /**
   * The request carried no checkout for us to act on, and this is a route that would have
   * started one: nothing was charged and no order was placed.
   */
  checkoutNotIdentified:
    "We could not tell which checkout this was, so nothing was charged and no order was placed. Reload the page and try again; if it still does not work, start a new checkout from your cart.",
  /**
   * The same condition on the route that reports whether a payment went through. It cannot
   * say nothing was charged: the buyer may have paid and be asking about it, which is the
   * case the session-gone answer in the same file was written for.
   */
  checkoutNotIdentifiedOnVerify:
    "We could not tell which checkout this was, so there is nothing we can confirm from this page. Nothing was changed. Reload the page and try again.",
  /**
   * Another request from this shop is in flight. Retrying is the right advice here: the
   * first one finishes in a moment.
   */
  withdrawalInProgress:
    "Another withdrawal from this shop is in progress right now, so this one was not started and nothing was changed. Try again in a moment.",
  /**
   * Two writers met on one order: a buyer's report and something else changing the order while
   * it was being sent. This one filed nothing, and the sentence says only that. The photos half
   * is unconditional and still honest: this branch is reached only when neither a case nor a
   * claim is visible, so adding them again is right whether the other attempt's uploads were
   * discarded or left in storage - and silence would send the buyer to resend without the
   * evidence.
   */
  problemReportRacedAnotherChange:
    "Something else changed this order while your report was on its way, so the report was not filed and nothing was changed. Send it again, and add the photos again if you attached any.",
  /**
   * The delivery-step update arrived without the order or without the step. The step is what
   * the person chose, so the sentence sends them back to the control they used.
   */
  deliveryStepNotIdentified:
    "We could not tell which order or which step this was for, so nothing was changed. Open the order again and set the step.",
  /**
   * The checkout has no order waiting to be placed. The read behind this answer filters
   * `pending_payment` in the where, so it does not match an order that was already placed and
   * paid: this click placed nothing and charged nothing, and that is what the sentence says.
   *
   * What it must not say is that the buyer has no order. A paid order on the same checkout is
   * invisible to that read, so the next step sends them to their orders rather than asserting
   * there is nothing there.
   */
  checkoutNoOrderToPlace:
    "There is no order waiting to be placed for this checkout, so this click placed nothing and nothing was charged. If you have already placed it, it is on your orders page. Otherwise start again from your cart.",
  /**
   * The account has no shop behind it, on the route that asks for money. The shop lookup is that
   * handler's first statement, before any read or write, so "nothing was requested" is literally
   * true here - and it is the reassurance that matters on the arm where a seller is trying to get
   * their money out. The one next step that exists is the account it was asked from.
   */
  withdrawalNoShopOnRequest:
    "We could not find the shop this account sells through, so nothing was requested. If you sell under a different account, sign in with that one.",
  /**
   * The same fact on the route that lists the seller's own requests. "Nothing was requested" would
   * describe an action the caller never took - a GET requests nothing - so it is left out and the
   * sentence says what the arm actually has to say: there is nothing to show.
   */
  withdrawalNoShopOnRead:
    "We could not find the shop this account sells through, so there is nothing to show here. If you sell under a different account, sign in with that one.",
  /** The same fact on the route that cancels one: nothing was cancelled. */
  withdrawalNoShopOnCancel:
    "We could not find the shop this account sells through, so this request was not cancelled and nothing was changed. If you sell under a different account, sign in with that one.",
  /**
   * The cancel route arrived without a request to cancel. The seller named no request, so the
   * sentence sends them back to the list they can name one from.
   */
  withdrawalRequestNotNamed:
    "We could not tell which request this was, so nothing was changed. Open the request from the list and try again.",
} as const;

/**
 * Every sentence above, for the case that bans our own vocabulary across the set.
 *
 * A list rather than a loop over the object at the call site: a sentence added to the object
 * is in this list by construction, so the ban covers it the moment it is written.
 */
export const MONEY_REFUSAL_SENTENCES: string[] = Object.values(MONEY_REFUSALS);

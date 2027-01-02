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
   *
   * It names the cart, not the reload it used to. A reload of the page that prints this sentence
   * re-reads the same URL and lands on the same screen, so it could not change anything in the
   * state that produces the answer. The control that does exist on both screens that print it is
   * the cart - the card screen's "Back to Cart" button and the cash box's inline "Back to cart" -
   * so the sentence names that instead.
   *
   * This arm cannot be reached from the shipped page. The checkout page reads its checkout from
   * the session in its own URL (`searchParams.get("sessionId")`, `checkout/page.tsx:96`); with no
   * session id it sets `unconfirmed` (`:101`) and returns the unconfirmed screen at `:284` before
   * any form renders, so nothing on that page posts the body this refusal answers. The sentence is
   * for a client that posts to the route without going through the page, and the one instruction
   * in it - the cart - is still the true one for a person reading it there.
   */
  checkoutNotIdentified:
    "We could not tell which checkout this was, so nothing was charged and no order was placed. Go back to your cart and start the checkout again.",
  /**
   * The same condition on the route that reports whether a payment went through. It cannot say
   * nothing was charged: the buyer may have paid and be asking about it, which is the case the
   * session-gone answer in the same file was written for. So it says what it can - this page
   * cannot confirm - and sends them where the answer is: their own orders, where the row shows
   * whether the payment completed, and the contact page, which exists on the buyer side.
   *
   * It is the one sentence in this set that may not claim what did not change, and the case that
   * pins the set names it as that exception rather than quietly dropping the rule.
   *
   * The checkout page shows this same sentence when its URL carries no session id
   * (`apps/user-ui/src/utils/checkout-unconfirmed-copy.ts`), because it is the same state seen
   * from the other side; `tests/unit/checkout-unconfirmed-copy.spec.ts` holds the two equal.
   */
  checkoutNotIdentifiedOnVerify:
    "We could not tell which checkout this is, so this page cannot confirm whether your payment went through. Check your orders, where the order shows whether it did. If that does not make it clear, use the contact page and tell us when you paid.",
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
   * their money out.
   *
   * Two next steps, because there are two ways an account arrives here with no shop: a seller who
   * never finished setting up, and a seller signed in under an account that does not sell. The
   * earlier wording named only the second and sent the first into a loop - sign in again, to the
   * same empty account - which is the failure the sentences below were rewritten to stop making.
   */
  noShopOnRequest:
    "We could not find a shop on this account, so nothing was requested. Finish setting up your shop, or sign in with the account that sells.",
  /**
   * The same fact on the routes that only read. "Nothing was requested" would describe an action
   * the caller never took - a GET requests nothing - so it is left out and the sentence says what
   * the arm actually has to say: there is nothing to show.
   */
  noShopOnRead:
    "We could not find a shop on this account, so there is nothing to show here. Finish setting up your shop, or sign in with the account that sells.",
  /** The same fact on the route that cancels one: nothing was cancelled. */
  noShopOnCancel:
    "We could not find a shop on this account, so this request was not cancelled and nothing was changed. Finish setting up your shop, or sign in with the account that sells.",
  /** The same fact where a payout destination is being saved. */
  noShopOnDestinationSave:
    "We could not find a shop on this account, so nothing was saved. Finish setting up your shop, or sign in with the account that sells.",
  /** The same fact where a payout destination is being removed. */
  noShopOnDestinationRemove:
    "We could not find a shop on this account, so nothing was removed. Finish setting up your shop, or sign in with the account that sells.",
  /** The same fact where a seller answers a buyer's help request: the answer was not sent. */
  noShopOnHelpAnswer:
    "We could not find a shop on this account, so your answer was not sent. Finish setting up your shop, or sign in with the account that sells.",
  /**
   * The order being read is on another account. A seller's own read of an order their shop did not
   * sell is the same fact from the other side, and it has its own sentence below because the next
   * step differs: a buyer has one account, and a seller can sell under more than one.
   *
   * "There is nothing to show here" rather than "nothing was changed": this arm only reads, and a
   * reassurance about a change nobody tried to make describes an action the caller never took.
   */
  orderOtherAccountRead:
    "This order is on a different account, so there is nothing to show here. Sign in with the account you placed it with.",
  /**
   * An operator reached the order's WhatsApp link, whose route is behind `isAuthenticated` alone.
   * The kind is known and the reason is not the kind: the link is the buyer's way to message the
   * shop, or the shop's way to message the buyer, and an operator is neither. The unknown-kind
   * sentence below would misname a reader whose kind we can see.
   */
  orderLinkNotForOperator:
    "This link belongs to the buyer and the shop on the order, so there is nothing to show here.",
  /** The same fact where the caller asked to cancel it. */
  orderOtherAccountCancel:
    "This order is on a different account, so it was not cancelled and nothing was changed. Sign in with the account you placed it with.",
  /** The order a seller asked for is not their shop's, on a read. */
  orderNotFromThisShopRead:
    "This order is not from your shop, so there is nothing to show here. If you sell under more than one account, sign in with the one that sold it.",
  /** The same fact where the seller asked to move the order's delivery step. */
  orderNotFromThisShopAction:
    "This order is not from your shop, so nothing was changed. If you sell under more than one account, sign in with the one that sold it.",
  /**
   * The token's role is none of buyer, seller or operator. Nothing true can be promised about a
   * next step - signing in again lands on the same account - so the sentence says what it knows and
   * stops. An honest stuck sentence is better than a step that goes round in a circle.
   */
  accountKindUnknownRead:
    "We could not tell what kind of account this is, so there is nothing to show here.",
  /** The same fact where something was being changed. */
  accountKindUnknownAction:
    "We could not tell what kind of account this is, so nothing was changed.",
  /**
   * A buyer reached a step that belongs to the shop - the uncollected-COD close, whose chain is
   * seller, then this arm, then the unknown-role one. The kind of account is known here, so the
   * unknown-kind sentence would be false; what is true is that the step is the shop's, and the
   * buyer's own way to raise the same thing is a case from their order.
   */
  buyerOnShopOnlyAction:
    "This step belongs to the shop, so nothing was changed. If something is wrong with the delivery, open a case from your order.",
  /**
   * An operator-only action, reached by an account that is not an operator. The guard is enforced
   * where the flag is read as well as on the route, so this arm is the reuse case and a demoted or
   * buyer-primary session. "Sign in with one" is the step that exists: the console is a separate
   * login.
   */
  operatorOnlyAction:
    "Only an operator account can do this, so nothing was changed. Sign in with one.",
  /**
   * The cancel route arrived without a request to cancel. The seller named no request, so the
   * sentence sends them back to the list they can name one from.
   */
  withdrawalRequestNotNamed:
    "We could not tell which request this was, so nothing was changed. Open the request from the list and try again.",
  /**
   * The earning the reversal removes changed under it: the row it read was gone or replaced by
   * the time it deleted, so the step was left where it was. Zero is a different case and the
   * code tells them apart - this is the one where the reader saw a row and could not remove it.
   */
  deliveryEarningChanged:
    "Something else changed the seller's money for this delivery while the step was being undone, so the step was left as it was and nothing was changed. Open the order again and check the delivery step.",
  /**
   * The order names no shop, so the correction has no wallet to hold the lock it takes. Refused
   * rather than run without one: a money movement that silently skips its lock is worse than one
   * that fails, and an order with no shop is a data defect a person has to fix.
   */
  orderNamesNoShop:
    "We could not find the shop this order belongs to, so the delivery step was left as it was and nothing was changed. This is ours to repair, and the step can be undone once the order names its shop.",
  /**
   * The lost-chargeback close met another change to the same order at the same moment and wrote
   * nothing. The arm it answers is a write conflict, refused before commit, so the claim holds; a
   * transaction the client cannot say committed or not never reaches this sentence, because the
   * route answers that one loud rather than borrowing words that would be false on it.
   *
   * The second half is the part a person needs: the other change may have recorded the loss
   * already, and only the order says which, so the sentence sends them back to it rather than to
   * the button. "Try again" would invite a second close on an order that no longer needs one.
   */
  chargebackCloseWriteConflict:
    "Another change to this order was saved at the same moment as this close, so nothing was changed by this click and the loss is not recorded by it. Open the order again: if the loss is on it, the other change recorded it and there is nothing left to do; if it is not, close it again.",
  /**
   * Cash on delivery, on a shop that delivers with its own courier. Bingo's money model depends on
   * collecting the payment and paying the shop from the wallet; a seller's own courier taking the
   * cash leaves the commission as a debt nothing holds money against. So the order is refused before
   * it is placed, in the buyer's terms rather than in ours.
   */
  ownDeliveryNeedsPrepaid:
    "This shop delivers its own orders, so cash on delivery is not available for it. Nothing was charged and nothing was placed. Pay online to order from this shop.",
} as const;

/**
 * Every sentence above, for the case that bans our own vocabulary across the set.
 *
 * A list rather than a loop over the object at the call site: a sentence added to the object
 * is in this list by construction, so the ban covers it the moment it is written.
 */
export const MONEY_REFUSAL_SENTENCES: string[] = Object.values(MONEY_REFUSALS);

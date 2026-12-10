/**
 * Row 1302: closing a case without a payout, and the sentence that has to come first.
 *
 * no_refund is not a quiet close on an order still waiting for its payment. The
 * decision completes the sale: the order goes Paid and the stock is taken. It does
 * not pay the seller - completeOrders writes no seller ledger row, and the earning
 * follows its own maturity path afterwards. If the completion refuses, the order is stamped for the
 * reconciliation queue and a person has to clear it there. A button reading "no
 * refund" that does not say that is a button that pays a seller by surprise.
 *
 * The two sentences are separate constants on purpose. If one template could
 * render both, someone would shorten it one day and the money sentence would go
 * with it.
 */
const NO_REFUND_MONEY_SENTENCE =
  "This closes the case with no refund to the buyer, and the money stays with the seller: the sale stands, the order completes and the stock is taken. The seller's earning follows its normal path afterwards, not this click. The order only completes if the payment provider confirms the money was taken, so if it cannot be confirmed - a declined card, an abandoned 3-D Secure challenge, a rail with no capture check, or an answer nobody could read - the order is stamped for the reconciliation queue and a person has to clear it there. Nothing on this screen can undo it.";

const NO_REFUND_QUIET_SENTENCE =
  "This closes the case with no refund. The order is left exactly as it is and no money moves.";

/** Replacement moves nothing either, and it never wears the payment warning. */
export const REPLACEMENT_SENTENCE =
  "This closes the case as a replacement: the buyer is owed a replacement, and the order is left exactly as it is. No money moves.";

/**
 * Which sentence a no-refund close shows, decided by the order's own state.
 *
 * Exported so a case can pin both branches without mounting the panel: the money
 * sentence is the one thing this control must not lose, and a test that only reads
 * the rendered DOM for one status would not notice the other one going quiet.
 */
export const noRefundConfirmation = (orderStatus?: string | null): string =>
  orderStatus === "pending_payment" ? NO_REFUND_MONEY_SENTENCE : NO_REFUND_QUIET_SENTENCE;


/**
 * Row 1302, commit 2: reopening a decided case.
 *
 * A reopen puts the case back to open and holds the order's funds again. It does not
 * undo what the decision already did to the order: a sale a no-refund close completed
 * stays completed and the stock stays taken. Saying so before the click is the point;
 * a reopen read as an undo is how an admin expects the order to move back.
 *
 * Limits: this sentence describes a reopen that happens, and says nothing about when one
 * is refused. The route refuses while money has settled on the order, while the seller's
 * wallet could not carry the re-hold, and on a case the bank closed - because the reopen
 * clears the case's own refund status and decision amount, and that case would then read
 * as one with no refund. The sentence above is about the order; the refusal sentence is
 * where a person learns what the reopen would clear.
 */
export const REOPEN_SENTENCE =
  "This puts the case back to open and holds this order's funds again, so it can be decided a second time. It does not undo the first decision: an order that decision completed stays completed and its stock stays taken.";

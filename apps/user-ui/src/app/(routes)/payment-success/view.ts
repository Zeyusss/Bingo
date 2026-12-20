// What the payment-success page shows, and why. Kept out of the component so
// the rule can be tested: the page used to believe the URL, and a crafted or
// stale /payment-success?redirect_status=succeeded link showed a success screen
// (and emptied the cart) with no payment behind it.
//
// The other direction held for longer: ?redirect_status=failed told the buyer
// "You have not been charged for this attempt" without asking the server
// anything, so a payment that had landed could be announced as a failed one, and
// a stale tab could repeat it. Stripe puts redirect_status on the return URL, but
// it describes the step the buyer just finished, and it is a string anyone can
// type: a card decline redirects with "failed", and so does a hand-written link.
//
// ?method=cod was the same mistake in a quieter place: it chose whether a Pending
// order counted as placed, so a cash buyer who arrived without it was shown the
// "we could not confirm" alarm for an order that had been placed. The order row
// carries its own paymentMethod, so nothing here reads a query string at all.
// decideView answers for every visit, from the rows the server returns.
//
// The row's own `status` column is the third thing this page had to stop trusting on
// its own. The order service folds the log into a stage and sends it beside the column,
// and the two can disagree: a card order whose column still reads Paid and whose log
// ends with an admin cancellation arrives as one row carrying both
// `"status": "Paid"` and `"orderStage": "cancelled"`. This screen read the column, so
// it printed "Payment Successful - your order has been placed successfully!" with
// confetti for an order whose own page printed "Cancelled". The fold is the record the
// other screens already read, so it decides here too - see foldSaysCancelled.

import { isCashOnDelivery } from "@packages/utils/payment-method";
import type { OrderStage } from "@packages/utils/order-state";

// `unconfirmed` is a read that succeeded and found no placed order: the page knows
// something. `unknown` is the window ending with no usable answer to the latest
// look - a refusal, a 500, a dropped connection - which says nothing about the
// payment, so it must not borrow the sentence that sounds like a verdict on it.
// The latest look, not the window: an earlier successful read does not make the
// lost answer any less lost, and the copy must not claim the page never read.
export type View = 'checking' | 'success' | 'processing' | 'unconfirmed' | 'unknown';

// A card payment is real only when the order reached Paid. Pending is not a
// card state: a card order waits as pending_payment until the webhook confirms it.
export const CARD_PAID = new Set(['Paid']);

// Cash on delivery: the placed order is the proof. Pending is the COD placed
// state; Paid is a COD order the buyer has since settled at the door.
export const COD_PLACED = new Set(['Pending', 'Paid']);

type OrderRow = {
  id?: string;
  status?: string | null;
  paymentMethod?: string | null;
  /**
   * The folded stage the order list sends on every row, from the same log the order's
   * own page folds (`orderStageOf` in @packages/utils/order-state, which owns the
   * vocabulary and the precedence). Absent only on a payload older than the field.
   */
  orderStage?: OrderStage | null;
};

/**
 * Whether the fold says this order was cancelled.
 *
 * The column and the fold answer the same question and the list sends both, so they can
 * disagree - and when they do, the fold is the one that read the log. A cancelled order
 * is not a placed order even when its column still reads Paid: the column is moved by the
 * route that takes the money, and a cancellation after that point does not move it back,
 * so the stale word is the expected shape rather than a rare one.
 *
 * The fold can only veto here, never grant. Its three stages say where the order's life
 * stands, not whether the money landed, and `in_progress` is what a card order looks like
 * in the second between the webhook and the redirect - so requiring the fold to say
 * something positive would turn every just-paid order into a refusal. A row the fold does
 * not call cancelled is judged by its column, which is what keeps a normal paid order a
 * success and leaves a row with no readable history behaving exactly as it did.
 */
export const foldSaysCancelled = (order: OrderRow): boolean => order.orderStage === 'cancelled';

/** Whether this row, judged by its own payment method, is a placed order. */
export const isPlacedOrder = (order: OrderRow): boolean => {
  if (foldSaysCancelled(order)) return false;
  return isCashOnDelivery(order.paymentMethod)
    ? COD_PLACED.has(order.status ?? '')
    : CARD_PAID.has(order.status ?? '');
};

/**
 * The row a success screen is about: the first order in the session that actually
 * qualified. The page used to pick its sentence from `some(row => is cash)`, which
 * asks whether any matched sibling is a cash order rather than which order made
 * the screen a success - so a card payment sat beside a cancelled cash sibling was
 * announced as a cash order.
 */
export const placedOrder = <T extends OrderRow>(orders: T[]): T | null =>
  orders.find((order) => isPlacedOrder(order)) ?? null;

/**
 * The success sentence, chosen from the row that qualified.
 *
 * A cash order that already reads Paid was settled at the door. Telling that buyer
 * "you will pay in cash when it is delivered" asks someone who has already paid to
 * pay again, which is the worst sentence this page can print - so the promise of a
 * future payment is tied to the row's own status, not to the fact that it is cash.
 */
export const successCopy = (order: OrderRow | null): { title: string; text: string } => {
  if (!order || !isCashOnDelivery(order.paymentMethod)) {
    return {
      title: 'Payment Successful',
      text: 'Thank you for your purchase. Your order has been placed successfully!',
    };
  }
  if (order.status === 'Paid') {
    return {
      title: 'Order Placed',
      text: 'Thank you for your order. This cash order is already paid, so there is nothing to pay when it is delivered.',
    };
  }
  // Pending does not mean unpaid. A courier can remit the cash on a delivered
  // order without the status moving (wallet.ts:251-278 records the money and
  // :288-294 calls that normal before receipt confirmation), so a sentence that
  // promises a payment on delivery tells a buyer who has already handed the money
  // over to hand it over again - the same false claim as the Paid row, one state
  // earlier. Nothing the buyer's payload carries proves the cash is still due, and
  // the wallet's bookkeeping is not the buyer's to read, so the copy states what is
  // true in both cases and leaves the payment to the order's own page.
  return {
    title: 'Order Placed',
    text: 'Thank you for your order. This is a cash-on-delivery order, so no card payment was taken here; the order page shows where its payment stands.',
  };
};

/**
 * The view for this session's orders (already filtered to the sessionId), each
 * judged by its own payment method. `processing` means "not settled yet, look
 * again"; nothing here trusts a query string, so a direct visit to the page gets
 * the same answer as a real return.
 */
export const decideView = (orders: OrderRow[]): View => {
  // No row for this session yet. Nothing here means nothing was placed, and with
  // no row there is no payment method to reason from either, so keep looking.
  if (orders.length === 0) return 'processing';
  if (orders.some((order) => isPlacedOrder(order))) return 'success';
  // A cancelled order reads the same whether the fold or the column says so, and the
  // fold is asked first because it is the one that can see a cancellation the column
  // never recorded. Landing here rather than on `processing` matters for the shape the
  // column still calls pending_payment: nothing is coming for that order, so the window
  // would spend its looks learning what the fold already said.
  if (orders.some((order) => foldSaysCancelled(order) || order.status === 'Cancelled')) return 'unconfirmed';
  // pending_payment: the card step has not been confirmed by the webhook yet.
  if (orders.some((order) => order.status === 'pending_payment')) return 'processing';
  return 'unconfirmed';
};

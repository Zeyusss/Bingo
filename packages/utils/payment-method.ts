// One answer to "is this a cash on delivery order", for every path that has to
// decide whether money moved. The label is written by the order service, but a
// row from an older build or a hand edit can say "COD" or "Cash-on-Delivery",
// and a second test for the same question is how a cash order ends up in the
// card refund path, or a placed cash order reads as unconfirmed on the page that
// returns the buyer from checkout.
//
// This lives in the shared package so the service that writes the label and the
// screens that read it cannot drift apart again: the order service re-exports
// it, and user-ui and admin-ui import it from here.
export const CASH_ON_DELIVERY = /cash[\s_-]*on[\s_-]*delivery|\bcod\b/i;

export const isCashOnDelivery = (paymentMethod?: string | null): boolean =>
  CASH_ON_DELIVERY.test(paymentMethod ?? "");

// What checkout can actually take: a card through Stripe, or cash on delivery
// (see the checkout page's two paths). The cart panel advertises these, so the
// list lives beside the cash test rather than in the copy of one screen - a
// panel that names a method checkout cannot take is the same class of drift as
// two regexes for the same question.
//
// Row 325: the list was a constant, and cash is a deploy switch - the order service refuses a cash
// placement when ENABLE_COD is "false" (checkout.ts). A deploy that turned cash off still had three
// screens advertising it, so a buyer picked it and was refused at the last step. The flag is read on
// the server and passed down (apps/user-ui/src/shared/context/checkout-methods-context.tsx), and the
// list is built from it here, so the screens and the door answer one question.
export const CARD_PAYMENT_METHOD = { id: "card", label: "Card payment (Stripe)" } as const;
export const CASH_ON_DELIVERY_METHOD = { id: "cash", label: "Cash on delivery" } as const;

export type CheckoutPaymentMethod =
  | typeof CARD_PAYMENT_METHOD
  | typeof CASH_ON_DELIVERY_METHOD;

/**
 * The methods a deploy's checkout takes, in the order the screens print them.
 *
 * Cash last, because it is the one that can be off.
 */
export const checkoutPaymentMethods = (
  cashEnabled: boolean,
): readonly CheckoutPaymentMethod[] =>
  cashEnabled ? [CARD_PAYMENT_METHOD, CASH_ON_DELIVERY_METHOD] : [CARD_PAYMENT_METHOD];

/**
 * The deploy's cash switch, as the order service reads it.
 *
 * One comparison, in one place: the order service refuses a cash placement only when the value is
 * exactly "false", so a screen that treated an unset or misspelled value as "off" would hide a
 * method checkout takes, and one that treated "false" as "on" advertises a method it refuses.
 */
export const cashOnDeliveryEnabled = (value: string | undefined | null): boolean =>
  value !== "false";

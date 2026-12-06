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
export const CHECKOUT_PAYMENT_METHODS = [
  { id: "card", label: "Card payment (Stripe)" },
  { id: "cash", label: "Cash on delivery" },
] as const;

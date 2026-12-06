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

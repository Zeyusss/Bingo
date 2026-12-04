// One answer to "is this a cash on delivery order", for every path that has to
// decide whether money moved. The label is written by this service, but a row
// from an older build or a hand edit can say "COD" or "Cash-on-Delivery", and
// three different tests for the same question is how a cash order ends up in
// the card refund path and gets a refund status it should never have.
const CASH_ON_DELIVERY = /cash[\s_-]*on[\s_-]*delivery|\bcod\b/i;

export const isCashOnDelivery = (paymentMethod?: string | null): boolean =>
  CASH_ON_DELIVERY.test(paymentMethod ?? "");

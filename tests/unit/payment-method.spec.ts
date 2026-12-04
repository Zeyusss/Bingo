// One answer to "is this a cash on delivery order". The three places that used
// to answer it separately disagreed: the dispute path compared the exact string
// "Cash on Delivery", cancel-order used a loose regex, and the refund helper its
// own lowercased set, so a row labelled "COD" was cash in one path and a card in
// the next.
import { isCashOnDelivery } from "../../apps/order-service/src/utils/payment-method";

it("recognises every way a cash order label is written", () => {
  for (const label of [
    "Cash on Delivery",
    "cash on delivery",
    "COD",
    "cod",
    "Cash-on-Delivery",
    "cash_on_delivery",
  ]) {
    expect(isCashOnDelivery(label)).toBe(true);
  }
});

it("does not mistake a card order or a missing label for cash", () => {
  for (const label of ["Credit Card", "Card", "Visa", "paymob", "", null, undefined]) {
    expect(isCashOnDelivery(label)).toBe(false);
  }
});

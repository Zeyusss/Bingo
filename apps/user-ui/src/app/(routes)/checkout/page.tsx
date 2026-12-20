// Row 325: the server half of the checkout route. It reads the cash switch once and hands it to the
// client body, which draws the cash button only when this deploy takes cash - the order service
// refuses a cash placement on the same value.
import CheckoutClient from "./CheckoutClient";
import { cashOnDeliveryEnabled } from "@packages/utils/payment-method";

export default function Page() {
  return <CheckoutClient cashEnabled={cashOnDeliveryEnabled(process.env.ENABLE_COD)} />;
}

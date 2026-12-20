// Row 325: the route's server component, and the only place in it that reads the deploy's cash
// switch. The page itself is the client body beside this file; this wrapper exists so the flag can
// reach the two surfaces on it (the payment panel and the footer) without a client component trying
// to read a server variable, which Next answers with undefined in every client bundle.
import CartClient from "./CartClient";
import { cashOnDeliveryEnabled } from "@packages/utils/payment-method";

export default function Page() {
  return <CartClient cashEnabled={cashOnDeliveryEnabled(process.env.ENABLE_COD)} />;
}

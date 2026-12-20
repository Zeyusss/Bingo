// Row 325: the server half of the policy route, so the payment line can name what this deploy
// takes. The page body is BuyerPolicyClient beside this file.
import BuyerPolicyClient from "./BuyerPolicyClient";
import { cashOnDeliveryEnabled } from "@packages/utils/payment-method";

export default function Page() {
  return <BuyerPolicyClient cashEnabled={cashOnDeliveryEnabled(process.env.ENABLE_COD)} />;
}

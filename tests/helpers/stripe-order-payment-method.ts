import { readFileSync } from "node:fs";
import { join } from "node:path";

// Read the literal passed to completeOrders by payment_intent.succeeded. Using
// the production label rather than a fixture alias catches a mismatch at the
// writer/reader boundary. Fail closed if the writer changes shape.
export const stripeWebhookOrderPaymentMethod = (): string => {
  const source = readFileSync(join(__dirname, "../../apps/order-service/src/controllers/order/orders.ts"), "utf8");
  const label = /completedOrders\s*=\s*await completeOrders\(\s*completableOrders,\s*user,\s*\{[^}]*\bpaymentMethod:\s*"([^"]+)"/m.exec(source)?.[1];
  if (!label) throw new Error("Could not read the payment method written by Stripe order completion");
  return label;
};

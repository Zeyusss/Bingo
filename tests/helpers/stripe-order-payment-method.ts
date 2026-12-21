import { readFileSync } from "node:fs";
import { CHANNELS } from "../../packages/utils/payment-method";
import { join } from "node:path";

// Read the literal passed to completeOrders by payment_intent.succeeded. Using
// the production label rather than a fixture alias catches a mismatch at the
// writer/reader boundary. Fail closed if the writer changes shape.
export const stripeWebhookOrderPaymentMethod = (): string => {
  const source = readFileSync(join(__dirname, "../../apps/order-service/src/controllers/order/orders.ts"), "utf8");
  const written = /completedOrders\s*=\s*await completeOrders\(\s*completableOrders,\s*user,\s*\{[^}]*\bpaymentMethod:\s*(?:"([^"]+)"|CHANNELS\.(CARD|COD|PAYMOB))/m.exec(
    source,
  );
  if (!written) throw new Error("Could not read the payment method written by Stripe order completion");
  // A quoted literal is a legacy label; a channel constant is the canonical value the writers store
  // now. Both are the production label, which is what this helper hands the fixtures - and a writer
  // that changes shape again still fails here rather than silently feeding a stale one.
  if (written[1]) return written[1];
  return CHANNELS[written[2] as keyof typeof CHANNELS];
};

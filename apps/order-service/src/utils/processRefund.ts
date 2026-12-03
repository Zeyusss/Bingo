import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-06-30.basil",
});

/**
 * Processes a refund for a cancelled order.
 * Abstracted to support multiple payment providers.
 * When Paymob is integrated, add a case for paymentMethod === "paymob".
 */
export const processRefund = async (order: {
  id: string;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  total: number;
}): Promise<{ refunded: boolean; message: string }> => {
  const method = order.paymentMethod?.toLowerCase() ?? "";

  if (method === "cod" || method === "cash_on_delivery" || method === "cash on delivery") {
    return { refunded: false, message: "COD order — no payment to refund." };
  }

  if (method === "paymob") {
    // TODO: implement Paymob refund when Paymob is integrated
    return {
      refunded: false,
      message: "Paymob refund not yet implemented — process manually.",
    };
  }

  // Default: Stripe
  if (!order.paymentIntentId) {
    return {
      refunded: false,
      message:
        "No paymentIntentId on record — process refund manually in Stripe dashboard.",
    };
  }

  // The idempotency key makes a repeated call for the same order return the
  // same refund instead of issuing a second one.
  await stripe.refunds.create(
    { payment_intent: order.paymentIntentId },
    { idempotencyKey: `order-refund-${order.id}` },
  );

  return { refunded: true, message: "Stripe refund issued successfully." };
};

/**
 * Recovery check for a refund call whose answer was lost (for example a
 * timeout): the provider may already have the refund even though the call
 * threw. True = refund exists, false = definitely none, null = could not tell.
 */
export const refundAlreadyIssued = async (order: {
  paymentMethod: string | null;
  paymentIntentId: string | null;
}): Promise<boolean | null> => {
  const method = order.paymentMethod?.toLowerCase() ?? "";
  if (method === "cod" || method === "cash_on_delivery" || method === "cash on delivery") {
    return false;
  }
  if (method === "paymob" || !order.paymentIntentId) {
    return null;
  }
  try {
    const refunds = await stripe.refunds.list({
      payment_intent: order.paymentIntentId,
      limit: 1,
    });
    return refunds.data.length > 0;
  } catch {
    return null;
  }
};

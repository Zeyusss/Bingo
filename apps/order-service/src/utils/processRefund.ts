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

  // Refund this order's share, never the whole intent by default: several
  // legacy orders share one PaymentIntent, and cancelling one must not refund
  // the others. A zero/unknown total means the call is for the whole intent
  // (the out-of-stock path closes the entire session on purpose).
  const amount = order.total > 0 ? Math.round(order.total * 100) : undefined;

  // The idempotency key makes a repeated call for the same order return the
  // same refund instead of issuing a second one.
  await stripe.refunds.create(
    {
      payment_intent: order.paymentIntentId,
      ...(amount !== undefined ? { amount } : {}),
    },
    { idempotencyKey: `order-refund-${order.id}` },
  );

  return { refunded: true, message: "Stripe refund issued successfully." };
};

/**
 * Recovery check for a refund call whose answer was lost (for example a
 * timeout): the provider may already have the refund even though the call
 * threw. A refund that failed or was canceled does not count as issued - when
 * every attempt failed, one fresh retry is made with a new idempotency key
 * (the original key would just return the failed refund again).
 * True = money is refunded or on its way, false = definitely no refund,
 * null = could not tell.
 */
export const refundAlreadyIssued = async (order: {
  id?: string;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  total?: number;
}): Promise<boolean | null> => {
  const method = order.paymentMethod?.toLowerCase() ?? "";
  if (method === "cod" || method === "cash_on_delivery" || method === "cash on delivery") {
    return false;
  }
  if (method === "paymob" || !order.paymentIntentId) {
    return null;
  }
  let refunds;
  try {
    refunds = await stripe.refunds.list({
      payment_intent: order.paymentIntentId,
      limit: 10,
    });
  } catch {
    return null;
  }
  const issued = refunds.data.some(
    (r) => r.status === "succeeded" || r.status === "pending",
  );
  if (issued) return true;
  if (refunds.data.length === 0) return false;
  // Only failed/canceled attempts exist: retry once with a fresh key, scoped
  // to the order's share like the original call.
  const amount =
    order.total != null && order.total > 0
      ? Math.round(order.total * 100)
      : undefined;
  try {
    await stripe.refunds.create(
      {
        payment_intent: order.paymentIntentId,
        ...(amount !== undefined ? { amount } : {}),
      },
      {
        idempotencyKey: `order-refund-repair-${order.id ?? order.paymentIntentId}-${refunds.data.length}`,
      },
    );
    return true;
  } catch {
    return null;
  }
};

import Stripe from "stripe";
import { STRIPE_API_VERSION } from "@packages/libs/stripe/api-version";

// Pinned: an SDK bump must not migrate the API under every call site
// unreviewed. See packages/libs/stripe/api-version.ts.
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: STRIPE_API_VERSION,
});

// Stripe charges in minor units; the app stores floats. One place converts,
// so a refund is always the same number the charge was.
const toMinorUnits = (total?: number | null): number | undefined =>
  typeof total === "number" && Number.isFinite(total) && total > 0
    ? Math.round(total * 100)
    : undefined;

// A refund on a destination charge has to take the money back from the seller's
// Stripe account and hand the platform's application fee back too. Without
// both, the buyer is refunded out of the platform balance while the seller
// keeps their share for goods that were never shipped and the platform keeps a
// fee for a sale that was undone. Stripe reverses both proportionally when the
// refund is partial.
const refundBody = (
  order: { id?: string; paymentIntentId: string },
  amount?: number,
) => ({
  payment_intent: order.paymentIntentId,
  ...(amount !== undefined ? { amount } : {}),
  reverse_transfer: true,
  refund_application_fee: true,
  // Stamped so a later check can tell this order's refund from another order
  // that shares the same payment intent.
  ...(order.id ? { metadata: { orderId: order.id } } : {}),
});

const refundIsLive = (refund: { status?: string | null }) =>
  refund.status === "succeeded" || refund.status === "pending";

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
  const paymentIntentId = order.paymentIntentId;
  if (!paymentIntentId) {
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
  const amount = toMinorUnits(order.total);

  // The idempotency key makes a repeated call for the same order return the
  // same refund instead of issuing a second one.
  await stripe.refunds.create(refundBody({ id: order.id, paymentIntentId }, amount), {
    idempotencyKey: `order-refund-${order.id}`,
  });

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
      // One page big enough to hold every refund on a shared intent: a
      // smaller page hid this order's refund behind the others'.
      limit: 100,
    });
  } catch {
    return null;
  }

  const expected = toMinorUnits(order.total);
  const refundsForOrder = refunds.data.filter(
    (refund) => order.id && refund.metadata?.orderId === order.id,
  );
  if (refundsForOrder.some(refundIsLive)) return true;

  // Refunds written before the metadata stamp carry no order id, so an amount
  // match is the only way to attribute them. It must be an exact match: any
  // successful refund on the intent is not this order's money.
  const legacyMatch =
    expected !== undefined &&
    refunds.data.some(
      (refund) =>
        refundIsLive(refund) &&
        !refund.metadata?.orderId &&
        refund.amount === expected,
    );
  if (legacyMatch) return true;

  // Nothing was ever attempted: definitely not refunded.
  if (refunds.data.length === 0) return false;

  // Attempts exist but none of them is this order's money. Without the order's
  // share there is nothing safe to retry: refunding the whole intent would take
  // money back from orders that were never cancelled.
  if (expected === undefined) return null;

  // Retry once with a fresh key, scoped to this order's share.
  try {
    await stripe.refunds.create(
      refundBody({ id: order.id, paymentIntentId: order.paymentIntentId }, expected),
      {
        idempotencyKey: `order-refund-repair-${order.id ?? order.paymentIntentId}-${refunds.data.length}`,
      },
    );
    return true;
  } catch {
    return null;
  }
};

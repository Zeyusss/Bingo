// Whether the money for an order was actually taken, which is a different question from
// whether a payment was ever attempted.
//
// The completion a keep-the-money decision runs asks one thing about the order before it
// writes Paid and pays the seller: does the order carry a payment intent. That is a
// presence check, and its own comment says what it cannot see - an intent that was created
// and then declined, or left in requires_action by an abandoned 3-D Secure challenge,
// still carries its id. This asks the provider instead.
//
// The shape is copied from refundStateAtProvider (processRefund.ts), which is the same
// question about refunds and already answers it the way this needs: a state rather than a
// throw, "none" for cash on delivery, "unknown" for a provider that is not Stripe or for a
// call that throws. A caller that cannot read the provider refuses; it does not guess.
import { isCashOnDelivery } from "./payment-method";

export type CaptureState =
  /** The provider says the payment succeeded. The only state a completion may act on. */
  | "captured"
  /** The provider answered and the money was not taken: declined, abandoned, authorised only. */
  | "not-captured"
  /**
   * The order carries no payment intent at all, so the provider was never asked and has nothing to
   * report. Distinct from "not-captured" on purpose: that state means the provider answered about
   * an intent, and a sentence built for it - "the provider does not report its intent as succeeded"
   * - is a false premise about an order that never had one (row 1301).
   */
  | "no-intent"
  /** No provider holds this order's money, so there is no capture to ask about. */
  | "not-applicable"
  /** The provider could not be asked: the call failed, so nothing is known either way. */
  | "unknown"
  /**
   * The rail is known and the question has no implementation for it. Distinct from
   * "unknown" on purpose: nothing failed to be read here, so a case note that said "could
   * not be read" would send an admin looking for an outage that does not exist.
   */
  | "not-supported";

/**
 * Ask the order's provider what became of its payment.
 *
 * `order.paymentMethod` decides which provider is asked, the same split the refund path
 * makes (`payment-provider.ts`): cash on delivery has no intent and needs no answer, Paymob
 * is not Stripe and a Stripe intent lookup is the wrong question for it, and anything else
 * with an intent is a card payment the gateway took.
 */
/**
 * The rail the capture check has no implementation for, decided from the payment method alone.
 *
 * Exported so the queue can mark that option unavailable without asking anybody: which rails are
 * supported is a property of the rail, not of the payment, so the answer is the same before and
 * after a provider is called. `captureStateAtProvider` uses this too, so the plan and the read cannot
 * disagree about it - and the read stays the source of truth for every answer that needs a provider.
 */
export const isUnsupportedCaptureRail = (paymentMethod: string | null | undefined): boolean =>
  String(paymentMethod ?? "").toLowerCase() === "paymob";

export const captureStateAtProvider = async (order: {
  id?: string;
  paymentMethod: string | null;
  paymentIntentId: string | null;
}): Promise<CaptureState> => {
  if (isCashOnDelivery(order.paymentMethod)) return "not-applicable";
  const method = String(order.paymentMethod ?? "").toLowerCase();
  // Paymob is not Stripe, and a Stripe intent lookup is the wrong question for a rail this
  // lookup has no implementation for. Deliberate and temporary: when Paymob is configured,
  // completions on it stop until this check exists for it, and the case note is where that
  // is meant to be found - not in a seller who was not paid.
  if (isUnsupportedCaptureRail(method)) return "not-supported";
  if (!order.paymentIntentId) return "no-intent";

  let intent;
  try {
    // Loaded here rather than at the top of the file: shared.ts builds a Stripe client as
    // it loads, and the case sweep imports this module with no provider key.
    const { stripe } = require("../controllers/order/shared");
    intent = await stripe.paymentIntents.retrieve(order.paymentIntentId);
  } catch (error) {
    // A read that failed holds nothing either way, so "unknown" is the honest answer and
    // the caller refuses on it. A completion that cannot ask the provider is the same class
    // of guess as one that never checked.
    return "unknown";
  }

  // requires_capture is money authorised and not taken, and processing is not settled:
  // only "succeeded" is money the platform holds.
  return intent?.status === "succeeded" ? "captured" : "not-captured";
};

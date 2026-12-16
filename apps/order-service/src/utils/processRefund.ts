import Stripe from "stripe";
import { stripeClientOptions } from "@packages/libs/stripe/client";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { isCashOnDelivery } from "./payment-method";

const logger = createLogger("order-service");

// Pinned: an SDK bump must not migrate the API under every call site
// unreviewed. See packages/libs/stripe/api-version.ts.
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, stripeClientOptions());

// What a provider error means for the money this module is trying to send.
//
// All three provider calls below used to throw the error they caught away, so a
// rate limit, a dropped connection and a request Stripe will never accept were
// the same answer: the queue said the provider was unreadable, the repair attempt
// never ran, and no line anywhere said why. They are not the same fact. A
// retryable failure ends when the provider is reachable again; a permanent one
// ends with a person sending the money, because the same request will be refused
// however many times it is retried.
export type ProviderFailure = "retryable" | "permanent";

// Stripe's own error types, split by whether asking again can change the answer.
const PERMANENT_PROVIDER_ERRORS = new Set([
  "StripeInvalidRequestError",
  "StripeCardError",
  "StripeAuthenticationError",
  "StripePermissionError",
  "StripeIdempotencyError",
]);
const RETRYABLE_PROVIDER_ERRORS = new Set([
  "StripeConnectionError",
  "StripeRateLimitError",
  // Stripe's own 5xx: the request was fine and the provider could not serve it.
  "StripeAPIError",
]);

export const providerFailureOf = (error: any): ProviderFailure => {
  const type = String(error?.type ?? "");
  if (PERMANENT_PROVIDER_ERRORS.has(type)) return "permanent";
  if (RETRYABLE_PROVIDER_ERRORS.has(type)) return "retryable";
  const status = Number(error?.statusCode ?? error?.status ?? 0);
  if (status === 429 || status >= 500) return "retryable";
  if (status >= 400) return "permanent";
  // No type and no status: a timeout, a socket that died mid-request, or a bug in
  // this code. Retryable is the direction that cannot send money twice, so it is
  // the default.
  return "retryable";
};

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
//
// Those two flags are only valid when the payment really moved money to a
// seller (reverse_transfer) and really took a fee (refund_application_fee):
// Stripe rejects them otherwise. So the intent is read first and each flag
// follows what that intent actually did. If the intent cannot be read the
// refund is not guessed: the error goes to the caller, which already handles a
// failed refund (the order stays pending for the reconciliation job).
const refundBody = async (
  order: { id?: string; paymentIntentId: string },
  amount?: number,
) => {
  const intent = await stripe.paymentIntents.retrieve(order.paymentIntentId);
  const transferred = Boolean(intent.transfer_data?.destination);
  const tookFee = typeof intent.application_fee_amount === "number" && intent.application_fee_amount > 0;
  return {
    payment_intent: order.paymentIntentId,
    ...(amount !== undefined ? { amount } : {}),
    ...(transferred ? { reverse_transfer: true } : {}),
    ...(tookFee ? { refund_application_fee: true } : {}),
    // Stamped so a later check can tell this order's refund from another order
    // that shares the same payment intent.
    ...(order.id ? { metadata: { orderId: order.id } } : {}),
  };
};

// A refund that is outstanding at the provider. requires_action is in here on
// purpose: the SDK's statuses are pending, requires_action, succeeded, failed
// and canceled, and a requires_action refund is one waiting on the buyer's bank,
// which can still be cancelled and still takes the money. Leaving it out said
// "no refund exists", so the recovery path issued a repair refund on top of it
// and the buyer could be paid twice.
const refundIsLive = (refund: { status?: string | null }) =>
  refund.status === "succeeded" ||
  refund.status === "pending" ||
  refund.status === "requires_action";

/**
 * Processes a refund for a cancelled order.
 * Abstracted to support multiple payment providers.
 * When Paymob is integrated, add a case for paymentMethod === "paymob".
 */
/**
 * Why a person has to finish this refund, when the answer is `manual`.
 *
 * `manual` is one boolean over five different facts, and two of them are not the
 * same instruction. `provider-unreadable` means nobody read the provider: the money
 * may already be back, so the next step is to ask again, never to settle by hand.
 * The other four mean the provider answered: the money is owed and a person has to
 * send it. Both write `refundStatus: "manual"` today, which is why two orders that
 * differ in exactly that way are identical in every column, and why the one field
 * that separates them is `refundNote`, a sentence the sweep overwrites on the next
 * failed attempt. A sentence another writer rewrites cannot carry a fact, so the
 * fact travels here, typed, and the caller writes it into the row.
 */
export type RefundManualReason =
  | "provider-unreadable"
  | "provider-refused"
  | "provider-partial"
  | "provider-unattributable"
  | "no-provider";

export const REFUND_MANUAL_REASONS: readonly RefundManualReason[] = [
  "provider-unreadable",
  "provider-refused",
  "provider-partial",
  "provider-unattributable",
  "no-provider",
];

/**
 * The two answers that are the same `manual` and different instructions.
 *
 * An unread provider may be asked again; an answered refusal may not be re-sent.
 * Anything that counts attempts or escalates a person on a clock has to ask this
 * rather than read `manual`.
 */
export const mayBeAskedAgain = (reason: RefundManualReason | undefined | null): boolean =>
  reason === "provider-unreadable";

export const processRefund = async (
  order: {
    id: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total: number;
  },
  // The caller may name the amount (a partial refund from a case decision) and
  // the key it must be issued under. Both default to today's behaviour, so the
  // existing callers are unchanged: the whole order, under its own key.
  //
  // `providerChecked` says the caller has just asked refundAlreadyIssued about
  // this same order itself, so the check below would be a second read of the same
  // intent in one pass. It is not a way to send without asking: a caller that
  // leaves it out gets the check, which is the safe default for the next caller
  // written against this function.
  options: { amountMinor?: number; idempotencyKey?: string; providerChecked?: boolean } = {},
  // Three answers, not two. `pending` is a refund the provider accepted and has not
  // settled; `manual` is one no machine will ever send, because a person has to move
  // the money - the Paymob arm below and a row with no paymentIntentId. Everything
  // else throws. A caller that reads only `refunded` cannot tell manual from a
  // throw, and the buyer's email then promises a retry that never comes for a refund
  // a person has to make by hand.
): Promise<{
  refunded: boolean;
  pending: boolean;
  /**
   * The provider's own id for the refund this call issued, when it issued one. The sweep that
   * records the settled money needs it to say which refund the marker counts, so a refund the
   * provider later fails can take its money back off.
   */
  refundId?: string;
  manual?: boolean;
  /** Set whenever `manual` is true: which fact made it manual. */
  manualReason?: RefundManualReason;
  message: string;
}> => {
  // One test for "is this a cash order", shared with the controllers: a label
  // written by an older build ("COD", "Cash-on-Delivery") is still cash, and a
  // cash order must never reach the card refund call.
  if (isCashOnDelivery(order.paymentMethod)) {
    return { refunded: false, pending: false, message: "COD order — no payment to refund." };
  }

  const method = order.paymentMethod?.toLowerCase() ?? "";
  if (method === "paymob") {
    // TODO: implement Paymob refund when Paymob is integrated
    return {
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "no-provider",
      message: "Paymob refund not yet implemented — process manually.",
    };
  }

  // Default: Stripe
  const paymentIntentId = order.paymentIntentId;
  if (!paymentIntentId) {
    return {
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "no-provider",
      message:
        "No paymentIntentId on record — process refund manually in Stripe dashboard.",
    };
  }

  // Refund this order's share, never the whole intent by default: several
  // legacy orders share one PaymentIntent, and cancelling one must not refund
  // the others. A zero/unknown total means the call is for the whole intent
  // (the out-of-stock path closes the entire session on purpose).
  // A caller that names an amount must name one that can be priced, and that is judged BEFORE the
  // fallback rather than after it. The fallback is right for a caller that named nothing - the
  // whole-intent arms pass no amount on purpose - but a named amount that is not a finite number
  // is not "no amount": a NaN or an Infinity would be replaced by the order's total, and on a total
  // that does not parse by the whole intent, which is the largest refund this door can send. A
  // refund nobody can price is not sent at all.
  const suppliedAmount = options.amountMinor;
  if (suppliedAmount !== undefined) {
    if (typeof suppliedAmount !== "number" || !Number.isFinite(suppliedAmount)) {
      return {
        refunded: false,
        pending: false,
        message:
          "Nothing was sent: the amount this refund was given is not a finite number, so nobody can say what it would move. Nothing has moved, so nothing is recorded against this order.",
      };
    }
    if (Math.round(suppliedAmount) <= 0) {
      // A zero refund is not a refund: the provider refuses it, and the refusal comes back as an
      // attempt against a row that owed nothing - a "failed" refund on money there was none of,
      // which is a person's work for nothing. The cancellation door's figure is the order's total
      // less what settled, and a total that reads as zero or not at all prices that figure at zero,
      // so this is the one place that can stop the call for every caller.
      return {
        refunded: false,
        pending: false,
        message:
          "Nothing was sent: the amount this refund would move is zero, and a provider refund of zero is refused rather than sent. Nothing has moved, so nothing is recorded against this order.",
      };
    }
  }
  const amount = suppliedAmount === undefined ? toMinorUnits(order.total) : Math.round(suppliedAmount);

  // Before the first send, ask the question every other reader of this refund
  // already asks: is a refund for this order already at the provider? The two
  // callers that send on their own authority - a cancellation and a case
  // decision - reached create() without it, so a refund a person made by hand in
  // the provider's dashboard was invisible here: the dashboard stamps no order id
  // on it, so nothing on the order record says it happened, and the send below
  // went out under order-refund-<id>, a key the hand refund never used. The buyer
  // was paid twice for one order.
  //
  // Every send asks, whatever its amount and whatever the reason for it. A
  // deliberately smaller second send is not a reason to skip the question: it is
  // a reason the answer will usually be "not-issued", and then the send goes
  // ahead. The question is asked about the amount this send would move, not about
  // the order's share, so a partial send is matched against a refund of that same
  // partial amount. The sweep asks for itself and says so with providerChecked,
  // so one pass does not list the same intent twice.
  if (!options.providerChecked) {
    // Every order with no card provider returned above this point, and that is
    // what makes the answer below readable as permission to send. "not-issued"
    // means "the provider holds no refund for this order", not "no refund exists
    // anywhere" - a cash order takes "not-issued" from refundAlreadyIssued's own
    // cash short-circuit, and a paymob order takes "no-provider", neither of which
    // asks the provider anything. So if either return above were removed while
    // this check stayed here, that answer would fall through to the send. The
    // specs for both shapes pin that ordering.
    let already: RefundIssuedAnswer = "provider-unreadable";
    try {
      already = await refundAlreadyIssued(
        {
          id: order.id,
          paymentMethod: order.paymentMethod,
          paymentIntentId,
          total: order.total,
          // The amount this send would move, not the order's share.
          amountMinor: amount,
        },
        { repair: false },
      );
    } catch {
      // A check that throws is a check that did not answer, and no refund is sent
      // on an answer nobody got.
      already = "provider-unreadable";
    }
    if (already === "issued") {
      // Not "refunded": a live refund may still be settling, and only
      // refundStateAtProvider says whether the buyer has the money. Pending keeps
      // the row in front of the sweep, which asks that second question.
      return {
        refunded: false,
        pending: true,
        message:
          "A refund for this order is already at the payment provider, so nothing was sent; the reconciliation job confirms whether it has paid out.",
      };
    }
    if (already === "provider-unreadable") {
      // Not "pending": pending already means the provider holds this refund and is
      // settling it, and this answer means nobody read the provider at all. On a rate
      // limit or a 5xx the old answer walked through the case path as money moved -
      // refundStatus "pending" is in REFUND_STATUSES_THAT_MOVED_MONEY, so the decision
      // committed with the buyer's money recorded as sent while nothing was sent and no
      // sweep would look again. "manual" is the true answer: nothing was sent and a
      // person has to check the provider and settle it, which every caller records.
      return {
        refunded: false,
        pending: false,
        manual: true,
        // Not "provider-refused": nothing was asked and nothing answered. The
        // caller writes this as its own state, because "ask again" and "settle it
        // by hand" are different instructions and one of them can pay a buyer
        // twice.
        manualReason: "provider-unreadable",
        message:
          "The payment provider could not be read, so no refund was sent; a person has to check the provider and settle it.",
      };
    }
    if (already === "provider-refused" || already === "partial" || already === "unattributable") {
      // A person settles these: sending anything here is how a buyer was paid
      // twice for one order.
      return {
        refunded: false,
        pending: false,
        manual: true,
        manualReason:
          already === "provider-refused"
            ? "provider-refused"
            : already === "partial"
              ? "provider-partial"
              : "provider-unattributable",
        message:
          already === "provider-refused"
            ? "The payment provider refused the refund request (a permanent failure, not an outage), so a person has to send it."
            : already === "partial"
              ? "The provider already holds part of this order's money as a refund, so a person has to settle the rest."
              : "The provider holds a live refund on this payment that cannot be attributed to this order, so a person has to settle it.",
      };
    }
    // "not-issued" is the only answer that permits a send. "no-provider" is
    // unreachable here: the cash, paymob and no-payment-intent cases returned
    // above, before this point.
  }

  // The idempotency key makes a repeated call for the same order return the
  // same refund instead of issuing a second one.
  const refund = await stripe.refunds.create(await refundBody({ id: order.id, paymentIntentId }, amount), {
    idempotencyKey: options.idempotencyKey || `order-refund-${order.id}`,
  });

  // The answer decides what is true, not the fact that the call returned. A
  // refund that comes back pending has not moved the money yet, and one that
  // comes back failed or canceled has not moved it at all. Recording either as
  // refunded tells the buyer their money is back when it is not, and leaves no
  // job looking for it: the reconcile job only scans orders that are "pending".
  const status = refund?.status;
  if (status === "succeeded") {
    return {
      refunded: true,
      pending: false,
      refundId: typeof refund?.id === "string" ? refund.id : undefined,
      message: "Stripe refund issued successfully.",
    };
  }
  // requires_action is outstanding too, not a failure: throwing on it sent the
  // caller into the recovery path, which then issued a second refund on top of
  // the one the buyer's bank was already processing.
  if (status === "pending" || status === "requires_action") {
    return {
      refunded: false,
      pending: true,
      message:
        status === "pending"
          ? "Stripe accepted the refund and it is still pending; it has not settled yet."
          : "Stripe's refund is waiting on the buyer's bank (requires_action); it is outstanding, not failed.",
    };
  }
  // Thrown, not returned: the caller treats a throw as "no money moved" and runs
  // the recovery path, which can confirm the refund at the provider or undo the
  // cancellation. A failed answer is exactly that situation.
  //
  // Carries the provider's own word, because a throw is not one fact. This one is an answer - the
  // provider refused, so nothing moved - while a timeout or a 500 is no answer at all and the money
  // may have moved with the reply lost. Callers that treat every throw as "no money moved" keep
  // working unchanged; a caller that has to record which of the two happened reads this marker.
  throw Object.assign(
    new Error(
      `Stripe answered refund ${String(status ?? "(no status)")} for order ${order.id}; the money was not returned.`,
    ),
    { providerRefusal: status === "canceled" ? "cancelled" : "failed" },
  );
};

/**
 * Recovery check for a refund call whose answer was lost (for example a
 * timeout): the provider may already have the refund even though the call
 * threw. A refund that failed or was canceled does not count as issued - when
 * every attempt failed, one fresh retry is made with a new idempotency key
 * (the original key would just return the failed refund again).
 */

/**
 * What the recovery check answered.
 *
 * This used to be boolean | null, and null carried two unrelated facts: the
 * provider could not be read, and the provider answered something that cannot be
 * attributed to this order. A caller cannot tell "I could not ask" from "the
 * answer is not mine to decide", so a Stripe outage took the same path as a hand
 * refund from the dashboard. In the refund sweep that meant an attempt was
 * counted against the order, the buyer was told the refund could not be
 * confirmed, and the row was handed to a person after a day - for a provider that
 * was down for a minute. Worse, the shape invites the next caller to read a
 * failed read as "not true, so no refund exists" and issue a second one.
 *
 * So the answer is one of these, and exactly one of them is about the ask rather
 * than about the money:
 *
 * issued          = a live refund for this order exists (or the repair below sent
 *                   one). It may still be settling; this is "do not send another",
 *                   not "the buyer has the money" - that is refundStateAtProvider.
 * not-issued      = the provider definitely holds no refund for this order. The
 *                   only answer that permits another attempt.
 * provider-unreadable = the provider could not be asked, or the repair attempt's
 *                   answer was lost. Nothing is known, so nothing may be decided:
 *                   no attempt counted, nobody told, and no refund issued.
 * partial         = the provider holds this order's own refunds but they do not
 *                   cover its share (a 200-of-500 refund). A person settles it.
 * unattributable  = live refunds on the intent that carry no order id and do not
 *                   match this order's amount: a hand refund from the dashboard,
 *                   or another legacy order's share. Issuing here paid a buyer
 *                   twice. A person settles it.
 * no-provider     = there is no card provider to ask (cash on delivery, paymob,
 *                   or no payment intent on record). A person settles it.
 *
 * provider-refused = the provider answered the request with a failure that asking
 *                   again cannot change (an invalid request, a refused key). No
 *                   refund was issued, and none will be by retrying this: a
 *                   person settles it. Told apart from "provider-unreadable"
 *                   because that one ends when the provider is reachable again.
 *
 * "provider-unreadable" is the answer no caller may act on beyond waiting and
 * asking again, and every caller switches on all seven so the compiler fails when
 * a new one is added.
 */
export type RefundIssuedAnswer =
  | "issued"
  | "not-issued"
  | "provider-unreadable"
  | "provider-refused"
  | "partial"
  | "unattributable"
  | "no-provider";

export const refundAlreadyIssued = async (
  order: {
    id?: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total?: number;
    // The amount to match on, when the caller is not sending the order's whole
    // share. A partial send has to ask whether that exact amount is already out;
    // measured against the share, a hand refund of the partial amount reads as
    // "something else is on this intent" instead of "this is already sent".
    amountMinor?: number;
  },
  // A caller that only wants to know the provider's state passes repair: false.
  // The reconciliation job wants the repair - it is how a refund whose every
  // attempt failed gets sent - but an admin recording a hand payout must never
  // issue one: that moved real money and recorded nothing, on exactly the rows
  // this question exists for.
  options: { repair?: boolean } = {},
): Promise<RefundIssuedAnswer> => {
  const method = order.paymentMethod?.toLowerCase() ?? "";
  if (isCashOnDelivery(order.paymentMethod)) {
    return "not-issued";
  }
  if (method === "paymob" || !order.paymentIntentId) {
    return "no-provider";
  }
  let refunds;
  try {
    refunds = await stripe.refunds.list({
      payment_intent: order.paymentIntentId,
      // One page big enough to hold every refund on a shared intent: a
      // smaller page hid this order's refund behind the others'.
      limit: 100,
    });
  } catch (error) {
    // Not "no refund": the provider was never asked a question it answered. This
    // is the outage case, and it must not be mistaken for an answer - and it is
    // not the same as a request the provider refuses, which no retry will change.
    const failure = providerFailureOf(error);
    logger.error(
      `Refund check for order ${order.id ?? "(no id)"} on ${order.paymentIntentId}: ` +
        `the provider could not be read (${failure}): ${String((error as any)?.message ?? error)}`,
    );
    return failure === "permanent" ? "provider-refused" : "provider-unreadable";
  }

  const expected =
    typeof order.amountMinor === "number" && Number.isFinite(order.amountMinor)
      ? Math.round(order.amountMinor)
      : toMinorUnits(order.total);
  const refundsForOrder = refunds.data.filter(
    (refund) => order.id && refund.metadata?.orderId === order.id,
  );
  const liveForOrder = refundsForOrder.filter(refundIsLive);
  if (liveForOrder.length > 0) {
    if (expected === undefined) return "issued";
    const covered = liveForOrder.reduce((sum, refund) => sum + (refund.amount ?? 0), 0);
    if (covered >= expected) return "issued";
    // Some of this order's money came back, but not the order's share. Neither
    // "refunded" nor "nothing happened": saying issued here told an admin that a
    // 200-of-500 refund was the full refund, and saying not-issued would refund
    // the whole share on top of it.
    return "partial";
  }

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
  if (legacyMatch) return "issued";

  // Nothing was ever attempted: definitely not refunded.
  if (refunds.data.length === 0) return "not-issued";

  // Attempts exist but none of them is this order's money. Without the order's
  // share there is nothing safe to retry: refunding the whole intent would take
  // money back from orders that were never cancelled.
  if (expected === undefined) return "unattributable";

  // A live refund on this intent that carries no order id cannot be attributed
  // to anyone: it is either this order's money refunded by hand from the Stripe
  // dashboard, or another legacy order's share. An amount match above already
  // claimed the ones that are exactly this order's share, so what is left is a
  // different amount. Refunding here is what paid a buyer twice: a 200 EGP
  // charge, a 100 EGP order, an admin's 50 EGP hand refund without metadata,
  // and then another 100 EGP issued by this path. Nothing is issued; the order
  // stays pending and a person settles it.
  const unattributedLive = refunds.data.filter(
    (refund) => refundIsLive(refund) && !refund.metadata?.orderId,
  );
  if (unattributedLive.length > 0) {
    logger.error(
      `Refund check for order ${order.id ?? "(no id)"} on ${order.paymentIntentId}: ` +
        `${unattributedLive.length} live refund(s) without an order id ` +
        `(${unattributedLive.map((refund) => `${refund.id}:${refund.amount}:${refund.status}`).join(", ")}) ` +
        `against this order's ${expected}. Not issuing another refund; leaving it for manual settling.`,
    );
    return "unattributable";
  }

  // Every attempt on this intent failed or was cancelled: nothing moved. The job
  // sends one more attempt for this order's own share here; a read-only caller is
  // told that, so it can record the payout by hand instead of issuing a refund
  // nobody asked it for.
  if (options.repair === false) return "not-issued";

  try {
    await stripe.refunds.create(
      await refundBody({ id: order.id, paymentIntentId: order.paymentIntentId }, expected),
      {
        idempotencyKey: `order-refund-repair-${order.id ?? order.paymentIntentId}-${refunds.data.length}`,
      },
    );
    return "issued";
  } catch (error) {
    // The repair may have reached the provider before its answer was lost, so the
    // honest answer is that nobody knows. A failed read is not "not-issued":
    // sending another refund on it is the double payment this check exists for.
    // A permanent failure is different in one way that matters: the attempt will
    // be refused again, so the row needs a person rather than another sweep.
    const failure = providerFailureOf(error);
    logger.error(
      `Refund repair for order ${order.id ?? "(no id)"} on ${order.paymentIntentId}: ` +
        `the provider answered with a failure (${failure}): ${String((error as any)?.message ?? error)}`,
    );
    return failure === "permanent" ? "provider-refused" : "provider-unreadable";
  }
};

/**
 * Whether the buyer's money is actually back, which is a different question
 * from "may I issue another refund".
 *
 * refundIsLive answers the second one and must keep counting a refund the
 * provider is still moving: issuing another on top of it pays the buyer twice.
 * It is the wrong answer for the first question. A pending or requires_action
 * refund has not paid the buyer anything yet, and the refund sweep asked the
 * second question and wrote "refunded" on the answer - so a refund that can
 * still fail closed the order, told the buyer the money was returned, and left
 * nothing looking at it.
 * * succeeded = the provider paid this order's share back.
 * inflight  = a live refund exists for this order but the provider has not paid
 *             it out yet; it can still succeed or fail, and the sweep keeps the
 *             row pending until a person takes it at its day-long cutoff.
 * none      = the provider holds no live refund for this order. Only this answer
 *             may lead to another refund attempt.
 * unknown   = the provider could not be read, or what it holds cannot be
 *             attributed to this order (a refund without an order id, an order
 *             with no total to compare against). Nothing is written or issued on
 *             this.
 *
 * Kept separate from refundAlreadyIssued rather than shared with it: that
 * function also repairs a set of failed attempts, and its callers are the cancel
 * and case paths, which need that write. This one only reads.
 */
export type RefundProviderState = "succeeded" | "inflight" | "none" | "unknown";

// Rows 1190 and 1196. "unknown" was one answer to six different situations, and the
// sentence it produced could not name which one an operator was looking at: a rail that
// has no refund listing, an order with no payment intent, a provider read that failed, a
// refund that covers less than the order's share, attempts with no total to measure them
// against, and a live refund that carries no order id. Only the first three are a
// question that could not be put; the fourth is an answer with an amount in it, and the
// last two are answers that cannot be tied to this order. A person sent to "check the
// provider" for a read that never failed is sent looking for an outage that is not there,
// so the read returns the state AND why, and the caller decides with both.
//
// The reading is the source of truth. refundStateAtProvider below is the same read
// flattened to the four values its other callers ask for, so the classification can get
// finer without any money path changing what it does with the answer.
export type RefundQuestionUnaskable =
  /** The rail has no refund listing at all, so the question has no implementation for it. */
  | "rail_without_a_refund_listing"
  /** The order names no payment intent, so there is no payment at the provider to ask about. */
  | "no_payment_intent"
  /** The read itself failed: a rate limit, a dropped connection, a provider error. */
  | "provider_read_failed";

export type RefundAnswerUnattributable =
  /** Attempts exist, none carries this order's id or amount, and the order has no total to compare. */
  | "no_order_total"
  /** A live refund on the intent carries no order id: it may be this order's or another's. */
  | "refund_carries_no_order_id";

export type RefundProviderReading =
  /**
   * `refundIds` is the provider's own ids for the refunds this state was decided from. They
   * travel with the answer because the sweep that records the settled money needs to say
   * which refunds the marker counts - without them a refund that later fails cannot take its
   * money back off, and the marker stays high on the one path that talks to the provider.
   */
  | { state: "succeeded"; refundIds: string[] }
  | { state: "inflight"; refundIds: string[] }
  | { state: "none" }
  /**
   * Row 1196. The provider answered with money that is this order's, and less of it than
   * the order's share. The amounts travel with the state: before this they were discarded
   * when the state was flattened, so the clear had nothing to classify with and the log
   * had no figure to print - and the refusal it produced said the provider's answer could
   * not be established while the provider was holding the amount.
   */
  | {
      state: "partial";
      /** The refunds this partial answer was decided from. */
      refundIds: string[];
      /** What the provider has already paid back for this order. */
      settledMinor: number;
      /** Everything live for this order, settled money included: what is back or on its way. */
      liveMinor: number;
      /** The order's own total, the figure the share is measured against. */
      expectedMinor: number;
    }
  /** The question could not be put, and why. */
  | { state: "unaskable"; why: RefundQuestionUnaskable }
  /** The provider answered and the answer cannot be tied to this order, and why. */
  | { state: "unattributable"; why: RefundAnswerUnattributable };

export const refundReadingAtProvider = async (order: {
  id?: string;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  total?: number;
}): Promise<RefundProviderReading> => {
  if (isCashOnDelivery(order.paymentMethod)) {
    return { state: "none" };
  }
  const method = order.paymentMethod?.toLowerCase() ?? "";
  if (method === "paymob") {
    return { state: "unaskable", why: "rail_without_a_refund_listing" };
  }
  if (!order.paymentIntentId) {
    return { state: "unaskable", why: "no_payment_intent" };
  }

  let refunds;
  try {
    refunds = await stripe.refunds.list({
      payment_intent: order.paymentIntentId,
      // The same page size the recovery check uses: a smaller one hid this
      // order's refund behind the others' on a shared intent.
      limit: 100,
    });
  } catch (error) {
    // This function answers what the provider holds, and a failed read holds
    // nothing either way, so the question stays unanswered. The class still goes to
    // the log: "the provider refuses this request" and "the provider is down" send
    // whoever reads it to different places.
    logger.error(
      `Refund state for order ${order.id ?? "(no id)"} on ${order.paymentIntentId}: ` +
        `the provider could not be read (${providerFailureOf(error)}): ${String((error as any)?.message ?? error)}`,
    );
    return { state: "unaskable", why: "provider_read_failed" };
  }

  const expected = toMinorUnits(order.total);
  const refundsForOrder = refunds.data.filter(
    (refund) => order.id && refund.metadata?.orderId === order.id,
  );
  const settledForOrder = refundsForOrder.filter((refund) => refund.status === "succeeded");
  const liveForOrder = refundsForOrder.filter(refundIsLive);
  const settledMinor = settledForOrder.reduce((sum, refund) => sum + (refund.amount ?? 0), 0);

  // Money the provider has already paid comes first: a second refund still in
  // flight does not make the buyer less paid.
  const idsOf = (rows: any[]): string[] =>
    rows.map((refund) => String(refund.id ?? "")).filter((id) => id.length > 0);
  if (settledForOrder.length > 0) {
    if (expected === undefined || settledMinor >= expected) {
      return { state: "succeeded", refundIds: idsOf(settledForOrder) };
    }
  }

  if (liveForOrder.length > 0) {
    if (expected === undefined) return { state: "inflight", refundIds: idsOf(liveForOrder) };
    const covered = liveForOrder.reduce((sum, refund) => sum + (refund.amount ?? 0), 0);
    // Everything the order is owed is covered, but not all of it by money the
    // provider has paid: part of it is still moving, so it is not settled.
    if (covered >= expected) return { state: "inflight", refundIds: idsOf(liveForOrder) };
    // Some of this order's money came back, but not the order's share. This used to
    // answer "unknown" and throw both figures away; it is the one shape where the
    // provider's answer carries an amount that is this order's, so it is answered
    // with them (row 1196).
    return {
      state: "partial",
      refundIds: idsOf(liveForOrder),
      settledMinor,
      liveMinor: covered,
      expectedMinor: expected,
    };
  }

  // Refunds written before the metadata stamp carry no order id, so an exact
  // amount match is the only way to attribute one.
  if (expected !== undefined) {
    const legacy = refunds.data.filter(
      (refund) => refundIsLive(refund) && !refund.metadata?.orderId && refund.amount === expected,
    );
    if (legacy.length > 0) {
      return {
        state: legacy.some((refund) => refund.status === "succeeded") ? "succeeded" : "inflight",
        refundIds: idsOf(legacy),
      } as RefundProviderReading;
    }
  }

  // Nothing was ever attempted.
  if (refunds.data.length === 0) return { state: "none" };

  // Attempts exist but none carries this order's id or its exact amount, and
  // there is no total to compare against: nothing here can be tied to this
  // order, so no answer may be given.
  if (expected === undefined) return { state: "unattributable", why: "no_order_total" };

  // A live refund on this intent with no order id: this order's money paid by
  // hand from the dashboard, or another legacy order's share. Not attributable,
  // so not decided - and logged, because a person has to settle it.
  const unattributedLive = refunds.data.filter(
    (refund) => refundIsLive(refund) && !refund.metadata?.orderId,
  );
  if (unattributedLive.length > 0) {
    logger.error(
      `Refund state for order ${order.id ?? "(no id)"} on ${order.paymentIntentId}: ` +
        `${unattributedLive.length} live refund(s) without an order id ` +
        `(${unattributedLive.map((refund) => `${refund.id}:${refund.amount}:${refund.status}`).join(", ")}) ` +
        `against this order's ${expected}. Cannot say whether this order is refunded.`,
    );
    return { state: "unattributable", why: "refund_carries_no_order_id" };
  }

  // Every attempt on this intent failed or was cancelled: nothing moved.
  return { state: "none" };
};

/**
 * The same read, flattened to the four answers every other caller asks for.
 *
 * Six call sites compare this to a string - the cancel path, the case path, the refund
 * sweep, the admin refund queue and the chargeback close - and each of them is asking
 * "is the money back", not "which question could not be answered". A partial and both
 * kinds of unattributable answer are "unknown" to them, exactly as they were before the
 * reading existed, so a finer classification changes no money path's behaviour. The clear
 * route reads refundReadingAtProvider instead, because it is the one caller whose
 * sentence to an operator depends on the difference.
 */
/**
 * The provider's state for an order, with the refund ids it was decided from.
 *
 * `refundStateAtProvider` below answers the same question without them, because its callers
 * ask only "is the money back". The refund sweep asks a second thing - which refunds this
 * write is counting - so it reads this instead and passes the ids into the settled marker.
 */
export const refundAtProvider = async (order: {
  id?: string;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  total?: number;
}): Promise<{ state: RefundProviderState; refundIds: string[] }> => {
  const reading = await refundReadingAtProvider(order);
  switch (reading.state) {
    case "succeeded":
    case "inflight":
      return { state: reading.state, refundIds: reading.refundIds };
    case "none":
      return { state: "none", refundIds: [] };
    default:
      return { state: "unknown", refundIds: [] };
  }
};

export const refundStateAtProvider = async (order: {
  id?: string;
  paymentMethod: string | null;
  paymentIntentId: string | null;
  total?: number;
}): Promise<RefundProviderState> => {
  const reading = await refundReadingAtProvider(order);
  switch (reading.state) {
    case "succeeded":
    case "inflight":
    case "none":
      return reading.state;
    default:
      return "unknown";
  }
};

/**
 * What the payment provider says about one dispute.
 *
 * Row 1281. The reconciliation close records what the bank took on an order, and
 * nothing on that order says whether the bank has decided at all: the stamp means "a
 * dispute touched this payment", not "the dispute is over". A loss recorded on a live
 * dispute writes off money the bank may still hand back, and the seller's card stops
 * counting it as at risk - a figure that reads confidently wrong, which is worse than
 * one that is missing.
 *
 * The four answers this tree acts on, and the fifth that is not an answer:
 *
 *   open          the provider has not decided it, so there is no loss to record yet
 *   won           the money came back to the platform; nothing was lost
 *   lost          the bank kept it, and only this answer lets the close record a loss
 *   closed_other  closed with a status that is neither win nor loss - the safe reading
 *                 is "not a win", so the debit stands and the row stays for a person
 *   unreadable    the provider could not be asked. Not an answer, and the caller must
 *                 refuse rather than guess in either direction.
 *
 * The mapping is the dispute handler's own (orders.ts), kept here because the two read
 * the same provider fact: `warning_closed` and `prevented` never became a chargeback,
 * so they are wins; only "lost" is a loss.
 */
export type DisputeProviderState = "open" | "won" | "lost" | "closed_other" | "unreadable";

export const disputeStateAtProvider = async (disputeId: string): Promise<DisputeProviderState> => {
  const id = String(disputeId ?? "").trim();
  if (!id) return "unreadable";
  try {
    const dispute = await stripe.disputes.retrieve(id);
    const status = String((dispute as any)?.status ?? "");
    if (status === "lost") return "lost";
    if (status === "won" || status === "warning_closed" || status === "prevented") return "won";
    // Every other status the provider lists is a live dispute: needs_response,
    // warning_needs_response, under_review. They are open in the only sense this
    // function asks about - the bank has not finished with it.
    if (
      status === "needs_response" ||
      status === "warning_needs_response" ||
      status === "under_review"
    ) {
      return "open";
    }
    // A closed dispute with a status this build does not know. Not a win, and not a
    // reason to let a loss be recorded either: the caller refuses and names it.
    return status ? "closed_other" : "unreadable";
  } catch (error: any) {
    logger.error(
      `Dispute ${id} could not be read from the payment provider: ${error?.message ?? error}. ` +
        `Whether the bank decided it is unknown, so nothing may be recorded against it.`,
    );
    return "unreadable";
  }
};

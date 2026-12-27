// What a refund is, independent of who pays it. The case code calls this and
// never names a provider: COD today, Paymob when the account and terms exist,
// Stripe for the card orders the gateway already takes.
//
// The interface is deliberately small. A provider is asked one question ("give
// this order's money back") and answers with what actually happened, because the
// caller has to record the difference: a refund that came back pending has not
// moved the money, and one that failed moved nothing at all.
import { CHANNELS, channelOf } from "./payment-method";
// Type-only: processRefund builds a Stripe client at module load, so importing it for a
// value would give a COD-only deployment a client it has no key for.
import type { RefundManualReason } from "./processRefund";

export type RefundRequest = {
  order: {
    id: string;
    paymentMethod: string | null;
    paymentIntentId: string | null;
    total: number;
  };
  /** Minor units. Omitted means the whole order. */
  amountMinor?: number;
  /** Stable per movement: a retry must ask for the same refund, not a new one. */
  idempotencyKey: string;
};

/**
 * What the provider said, which is a different question from whether the call returned.
 *
 * `refunded`, `pending` and `manual` are the three answers that move money or owe it. `refused` is
 * a provider that answered and answered no - a failed or canceled refund - which proves nothing
 * moved. A call that never came back throws instead, and the caller has to record that as unknown:
 * without this word the only thing a caller could branch on was whether the call threw, and
 * processRefund throws for a returned "failed" exactly as it does for a timeout.
 */
export type RefundAnswer = "refunded" | "pending" | "manual" | "refused";

export type RefundResult = {
  provider: string;
  /** Which answer this is. */
  answer: RefundAnswer;
  /**
   * For a refusal, the provider's own word. A failed refund and a canceled one both mean no money
   * moved; they are different rows, and the note keeps which one it was.
   */
  refusal?: "failed" | "cancelled";
  /** The money is back with the buyer. */
  refunded: boolean;
  /** Accepted and outstanding: not settled yet, and not a failure. */
  pending: boolean;
  /**
   * Nothing was charged through this provider, so the refund is settled by hand
   * (a bank or wallet transfer for a cash order). The caller records it as
   * manual_pending and an admin marks it settled, which writes the ledger row.
   */
  manual?: boolean;
  /**
   * Which fact made this `manual`, when the provider that answered can say.
   *
   * Two answers are `manual` and they carry opposite instructions: `provider-unreadable` means
   * nobody read the provider, so it has to be asked again before anyone pays by hand, and
   * `provider-unreadable-permanent` means the read failed in a way asking again cannot change, so a
   * refund may already exist. This
   * field used to stop at the wrapper, so the case path stored `manual_pending` for both and
   * offered a hand payout with nothing read.
   */
  manualReason?: RefundManualReason;
  /** The provider's own handle for the refund, when it gives one. */
  reference?: string;
  message: string;
};

/**
 * Whether a person may pay this refund by hand without a read that establishes the provider did not.
 *
 * `no-provider` has nothing to read, and `provider-refused-send` means the provider answered a
 * refund request and said no, so the money has to move another way: those two are the hand-payout
 * route. Every other reason leaves the provider's state unknown or already holding money -
 * `provider-unreadable` (nobody read it), `provider-unreadable-permanent` (the read failed in a way
 * asking again cannot change, so a refund may already exist), `provider-partial` and
 * `provider-unattributable` - and paying any of
 * them by hand is how a buyer is paid twice for one order.
 *
 * A result that carries no reason at all is refused rather than paid. That is not the cash case any
 * more: the cash provider states `no-provider` like every other provider states its reason, so an
 * absence means a provider that did not say why, and paying that by hand is the double-pay this
 * function exists to refuse. The refusal is fail-closed at the caller, which records `unverified` -
 * the state whose settle route already says nothing may be paid until the provider has been read.
 *
 * `manualReason` on `RefundResult` stays optional, and that is deliberate rather than left over: the
 * reader refuses absence, so an omission fails closed instead of being read as cash. A later change
 * that makes the reader depend on the field being present has to delete this paragraph first.
 */
export const handPayableWithoutRead = (reason: RefundManualReason | null | undefined): boolean =>
  reason === "no-provider" || reason === "provider-refused-send";

export interface PaymentProvider {
  readonly name: string;
  refund(request: RefundRequest): Promise<RefundResult>;
}

/**
 * Cash on delivery. No provider ever held the money, so there is nothing to
 * reverse: the refund is a transfer the platform makes and an admin confirms.
 * Saying so is the honest answer; pretending a provider refunded would put a
 * "refunded" on an order no money came back for.
 */
export const codProvider: PaymentProvider = {
  name: "cod",
  async refund(request) {
    return {
      provider: "cod",
      answer: "manual",
      refunded: false,
      pending: false,
      manual: true,
      // The cash fact, in the vocabulary the rest of this file uses: `no-provider` means there is
      // nothing to read, which is exactly why a cash refund is settled by hand. Stated rather than
      // left absent, because absence now means a provider that did not say why, and that is not
      // payable.
      manualReason: "no-provider",
      message:
        "Cash on delivery: nothing was charged through a provider, so this refund is paid out by hand.",
    };
  },
};

/**
 * A provider that was never asked, because it is not set up. This is not a refusal: a refusal is an
 * answer, and this is the absence of one. It is still a definite "no refund was sent", which is what
 * makes it a failure a person can act on rather than an unknown - the difference the decision path
 * draws between `failed` and `unverified`.
 *
 * The caller reads the flag rather than the class, so a provider that cannot throw this class can
 * still carry the fact on any error it throws.
 */
export class ProviderNotConfiguredError extends Error {
  readonly refundNotSent = true;

  constructor(message: string) {
    super(message);
    this.name = "ProviderNotConfiguredError";
  }
}

/**
 * Paymob, when it exists. Registered as a refusal rather than omitted, so a
 * Paymob order reaching the refund path fails loudly with a reason instead of
 * falling through to another provider's API.
 *
 * It throws a marker rather than a bare Error because the throw means something specific: nothing
 * was sent and nothing can be, which the decision path has to tell apart from a call that never came
 * back. A bare Error there was recorded as an unreadable answer and told an admin to reconcile with
 * a provider nobody had called.
 */
export const paymobProvider: PaymentProvider = {
  name: "paymob",
  async refund() {
    throw new ProviderNotConfiguredError(
      "Paymob refunds are not configured: the account and its terms are not in place yet. Refund this order by hand.",
    );
  },
};

/**
 * Card orders. Wraps the refund path the service already uses, so the case code
 * gets the same Stripe behaviour the cancel path has (a destination charge's
 * transfer and application fee reversed, a pending refund reported as pending)
 * without knowing any of it.
 */
export const stripeProvider: PaymentProvider = {
  name: "stripe",
  async refund({ order, amountMinor, idempotencyKey }) {
    // Required here rather than imported at the top: processRefund builds a
    // Stripe client at module load, and a COD-only deployment has no key for it.
    // Same pattern the order controllers use for the same reason.
    // Typed as the module's own shape, for the reason the order controllers give at their own
    // requires: an untyped require erases the call's shape, which is how a partial refund came to be
    // requested at the order's whole total (#1956). What this call depends on is the two-argument
    // form: the order carries identity and its own total, and the figure this send moves is
    // `amountMinor` in the options - the only place processRefund reads it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { processRefund } = require("./processRefund") as typeof import("./processRefund");
    let result: any;
    try {
      result = await processRefund(order, { amountMinor, idempotencyKey });
    } catch (error: any) {
      // processRefund throws for a refund Stripe answered failed or canceled. That is a known
      // refusal, not a lost answer, and returning it as one is what lets the caller record "the
      // provider said no" instead of "nobody knows". Anything else thrown here - a timeout, a 500,
      // a lost connection - carries no marker and propagates, because for those the money may have
      // moved with the answer.
      const refusal = error?.providerRefusal;
      if (refusal !== "failed" && refusal !== "cancelled") throw error;
      return {
        provider: "stripe",
        answer: "refused" as const,
        refusal,
        refunded: false,
        pending: false,
        message: String(error?.message || "The payment provider refused this refund."),
      };
    }
    // A returned result that is none of the three answers nothing, and it used to read "refused":
    // the same lie as a throw with no marker, one line below it. `processRefund` only returns the
    // three arms today, so this is unreachable until a fourth is added - which is exactly when a
    // caller would act on it. A throw leaves the caller recording "unknown", which is the truth.
    if (!result.manual && !result.refunded && !result.pending) {
      throw new Error(
        `Stripe returned no refund answer for order ${order.id}: none of manual, refunded or pending, so whether the money moved is unknown.`,
      );
    }
    return {
      provider: "stripe",
      answer: (result.manual ? "manual" : result.refunded ? "refunded" : "pending") as
        | "manual"
        | "refunded"
        | "pending",
      refunded: result.refunded,
      pending: result.pending,
      // Dropped here, a refund no machine will send reached the case decision as
      // a failure: it records "failed" and offers a retry that answers the same
      // way. A person pays these.
      ...(result.manual
        ? { manual: true, ...(result.manualReason ? { manualReason: result.manualReason } : {}) }
        : {}),
      message: result.message,
    };
  },
};

export type ProviderLookup =
  | { ok: true; provider: PaymentProvider }
  // `not_configured` used to sit beside `unknown_method` and nothing ever produced it: a provider
  // that is registered but has no account answers by throwing `ProviderNotConfiguredError` from its
  // own `refund`, not by being refused here. Carried over, it would invite a caller to handle an
  // answer this function cannot give.
  | { ok: false; reason: "unknown_method"; message: string };

/**
 * Which provider owns an order's money. Cash is decided by the shared test the
 * rest of the service uses, so an order labelled "COD" by an older build is still
 * cash here.
 */
export const resolveProvider = (paymentMethod: string | null | undefined): ProviderLookup => {
  // The label is read once, by channelOf, and this function is a channel-to-provider registry. It
  // used to spell "paymob", "stripe", "card" and "credit card" itself, which is a second answer to
  // a question the shared module owns - and the reason a refund could take the cash arm in one file
  // and the card arm in another.
  const channel = channelOf({ paymentMethod });
  if (channel === CHANNELS.COD) return { ok: true, provider: codProvider };
  if (channel === CHANNELS.PAYMOB) return { ok: true, provider: paymobProvider };
  if (channel === CHANNELS.CARD) return { ok: true, provider: stripeProvider };
  const method = String(paymentMethod ?? "").toLowerCase();
  // No method recorded is not a card order: it is an order nobody can refund
  // through a provider, and sending it to Stripe would refund the wrong thing or
  // nothing at all while the case claimed it had.
  if (method === "") {
    return {
      ok: false,
      reason: "unknown_method",
      message: "This order has no payment method recorded, so no provider can refund it. Refund it by hand.",
    };
  }
  return {
    ok: false,
    reason: "unknown_method",
    message: `No refund provider handles the payment method "${paymentMethod}".`,
  };
};

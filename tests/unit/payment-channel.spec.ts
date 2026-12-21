// One mapping from a payment-method label to the channel money arrived through.
//
// The label is free text a writer chose: "Cash on Delivery" from checkout, "Credit Card" from the
// paid-intent arm, "COD" or "Cash-on-Delivery" from an older build or a hand edit, "paymob" from the
// rail that has no account yet. Every money branch used to re-spell that set for itself - a regex in
// one module, a `!== "paymob"` in another - so the same row could take the cash arm in one file and
// the card arm in another. `channelOf` is the one reader of a label; these cases pin what it answers
// and that the two things built on it (the provider registry and the buyer's word) did not move.
import { CHANNELS, channelOf, isCashOnDelivery, isCod } from "../../packages/utils/payment-method";
import { paymentMethodWordOf } from "../../packages/utils/payment-copy";
import { resolveProvider } from "../../apps/order-service/src/utils/payment-provider";

const providerNameFor = (label: string | null) => {
  const answer = resolveProvider(label);
  return answer.ok ? answer.provider.name : answer.reason;
};

describe("channelOf", () => {
  it("names the channel whichever spelling the row carries", () => {
    for (const label of ["cod", "COD", "Cash on Delivery", "Cash-on-Delivery", "cash_on_delivery"]) {
      expect(channelOf({ paymentMethod: label })).toBe(CHANNELS.COD);
    }
    for (const label of ["card", "Card", "Credit Card", "credit-card", "stripe"]) {
      expect(channelOf({ paymentMethod: label })).toBe(CHANNELS.CARD);
    }
    for (const label of ["paymob", "Paymob", "PAYMOB"]) {
      expect(channelOf({ paymentMethod: label })).toBe(CHANNELS.PAYMOB);
    }
  });

  it("returns null for a label no channel claims, and never falls back to card", () => {
    // A default of card is the defect this exists to stop: a row nobody recorded a method for would
    // be sent to Stripe to refund money that was never charged there.
    for (const order of [
      {},
      { paymentMethod: "" },
      { paymentMethod: null },
      { paymentMethod: "bank transfer" },
      { paymentMethod: "instalments" },
    ]) {
      expect(channelOf(order as { paymentMethod?: string | null })).toBeNull();
    }
  });

  it("does not treat a bare `cash` as the cash channel, which is a spelling the tree carries", () => {
    // The admin reconciliation page handles "cash" beside the shared test
    // (dashboard/reconciliation/page.tsx: "lower === \"cash\" || isCashOnDelivery(method)"), which is
    // its own evidence that a row can carry it. The shared pattern asks for "cash on delivery" or
    // "cod", so a bare "cash" answers null here - and that is the behaviour this cut keeps, not one it
    // changes: at the base this label fell through resolveProvider to unknown_method and printed raw
    // on the buyer's page too. Pinned because nothing else does, so widening or narrowing the pattern
    // would move this row in or out of the cash arm with every case still green.
    expect(channelOf({ paymentMethod: "cash" })).toBeNull();
    expect(isCashOnDelivery("cash")).toBe(false);
    // And the spellings that are cash still are, so the pin cannot be satisfied by matching nothing.
    expect(channelOf({ paymentMethod: "cash on delivery" })).toBe(CHANNELS.COD);
  });

  it("treats a null channel as not cash, so an unreadable label never takes the cash arm", () => {
    expect(isCod(null)).toBe(false);
    expect(isCod(channelOf({ paymentMethod: "bank transfer" }))).toBe(false);
    expect(isCod(channelOf({ paymentMethod: "card" }))).toBe(false);
    expect(isCod(channelOf({ paymentMethod: "COD" }))).toBe(true);
    expect(isCod(channelOf({ paymentMethod: "Cash-on-Delivery" }))).toBe(true);
  });
});

describe("the provider registry built on the channel", () => {
  it("answers the same provider for every label it used to spell itself", () => {
    // The refactor is proved to be a refactor: these are the spellings resolveProvider matched
    // before it was expressed in terms of channelOf, and each still reaches its own provider.
    expect(providerNameFor("cod")).toBe("cod");
    expect(providerNameFor("Cash on Delivery")).toBe("cod");
    expect(providerNameFor("paymob")).toBe("paymob");
    expect(providerNameFor("card")).toBe("stripe");
    expect(providerNameFor("Credit Card")).toBe("stripe");
    expect(providerNameFor("stripe")).toBe("stripe");
  });

  it("still refuses an unrecorded or unrecognised label rather than guessing a provider", () => {
    expect(providerNameFor(null)).toBe("unknown_method");
    expect(providerNameFor("")).toBe("unknown_method");
    expect(providerNameFor("bank transfer")).toBe("unknown_method");
    // The sentence is the one the refund path prints, and it says what to do instead.
    const refusal = resolveProvider("");
    expect(refusal.ok).toBe(false);
    expect(!refusal.ok && refusal.message).toContain("Refund it by hand");
  });
});

describe("the buyer's word for the method", () => {
  it("prints the words checkout used, for a canonical value and for a legacy label alike", () => {
    // The writers store `card` and `cod` now; the page must not start telling buyers "card" where
    // it said "Credit Card", and a row written before the change must read the same.
    expect(paymentMethodWordOf("card")).toBe("Credit Card");
    expect(paymentMethodWordOf("Credit Card")).toBe("Credit Card");
    expect(paymentMethodWordOf("cod")).toBe("Cash on Delivery");
    expect(paymentMethodWordOf("Cash on Delivery")).toBe("Cash on Delivery");
    expect(paymentMethodWordOf("paymob")).toBe("Paymob");
    expect(paymentMethodWordOf(null)).toBeNull();
    // A label no channel claims is still printed rather than hidden: the row recorded a method.
    expect(paymentMethodWordOf("bank transfer")).toBe("bank transfer");
  });
});

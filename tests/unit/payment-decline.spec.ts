import {
  declineReason,
  isNoReasonGiven,
  paymentDeclineOf,
} from "../../apps/user-ui/src/shared/payment-decline";

// The order the webhook leaves behind after a declined attempt: still waiting
// for the money, with Stripe's reason and a count on it.
const declined = {
  status: "pending_payment",
  paymentMethod: "Credit Card",
  lastPaymentError: "card_declined: Your card was declined.",
  paymentFailureCount: 1,
};

describe("declineReason", () => {
  it("shows Stripe's message and not its code", () => {
    expect(declineReason("card_declined: Your card was declined.")).toBe(
      "Your card was declined.",
    );
  });

  it("falls back to the code when there is no message, in plain words and capitalised", () => {
    // The fallback starts a sentence, so it is capitalised: lowercase read as a
    // fragment in the middle of one.
    expect(declineReason("insufficient_funds")).toBe("Insufficient funds.");
  });

  it("leaves a sentence that ends in its own punctuation alone", () => {
    // Stripe writes "Your card was declined!" and "Do you want to try another
    // card?" - appending a full stop shipped "!." to the buyer.
    expect(declineReason("card_declined: Your card was declined!")).toBe(
      "Your card was declined!",
    );
    expect(declineReason("card_declined: Do you want to try another card?")).toBe(
      "Do you want to try another card?",
    );
  });

  it("adds the full stop Stripe's message may not carry", () => {
    expect(declineReason("card_declined: Your card was declined")).toBe(
      "Your card was declined.",
    );
  });

  it("says nothing when nothing was recorded", () => {
    expect(declineReason(null)).toBe(null);
    expect(declineReason("")).toBe(null);
    expect(declineReason("   ")).toBe(null);
  });

  it("treats the webhook's placeholder as no reason, not as a reason", () => {
    // payment_intent.payment_failed writes this literal when Stripe sent no
    // last_payment_error. Rendering it produced "no reason given." as a fragment.
    expect(declineReason("no reason given")).toBe(null);
    expect(isNoReasonGiven("no reason given")).toBe(true);
    expect(isNoReasonGiven("card_declined: Your card was declined.")).toBe(false);
  });
});

describe("paymentDeclineOf", () => {
  it("tells the buyer on an order that is still waiting for payment", () => {
    expect(paymentDeclineOf(declined)).toEqual({
      reason: "Your card was declined.",
      line: "Your card payment did not go through. Your card was declined.",
      closesOnItsOwn: true,
    });
  });

  // Row 1184. The page promised that an order waiting on a declined payment closes on its
  // own, which stopped being true when the order was stamped for reconciliation: the
  // abandonment sweep excludes a stamped order. The decline is still true and still shown;
  // the promise about what happens next is what goes.
  it("stops promising the order closes itself once a person is holding it", () => {
    const stamped = { ...declined, underReview: true };
    const decline = paymentDeclineOf(stamped);

    expect(decline?.line).toBe("Your card payment did not go through. Your card was declined.");
    expect(decline?.closesOnItsOwn).toBe(false);
    // The same row before the stamp: the promise is what the block was written for.
    expect(paymentDeclineOf(declined)?.closesOnItsOwn).toBe(true);
  });

  it("spells the attempt count rather than printing a number", () => {
    // A digit reads like a machine counting at the buyer.
    expect(paymentDeclineOf({ ...declined, paymentFailureCount: 2 })?.line).toBe(
      "Your card payment did not go through twice. Your card was declined.",
    );
    expect(paymentDeclineOf({ ...declined, paymentFailureCount: 3 })?.line).toBe(
      "Your card payment did not go through three times. Your card was declined.",
    );
  });

  it("says nothing once the payment lands", () => {
    // The same order after the webhook completes it: the decline is history.
    expect(paymentDeclineOf({ ...declined, status: "Paid" })).toBe(null);
  });

  it("says nothing for an order the sweep abandoned", () => {
    expect(paymentDeclineOf({ ...declined, status: "abandoned" })).toBe(null);
  });

  it("says nothing when no attempt was recorded", () => {
    expect(paymentDeclineOf({ ...declined, paymentFailureCount: 0 })).toBe(null);
    expect(paymentDeclineOf({ ...declined, paymentFailureCount: null })).toBe(null);
  });

  it("still speaks when the attempt has no reason to quote", () => {
    // The failed attempt is the condition, not the reason: a buyer who tried to
    // pay and failed is told even when Stripe recorded nothing.
    expect(paymentDeclineOf({ ...declined, lastPaymentError: null })?.line).toBe(
      "Your card payment did not go through, and no reason was given.",
    );
    expect(paymentDeclineOf({ ...declined, lastPaymentError: "" })?.line).toBe(
      "Your card payment did not go through, and no reason was given.",
    );
  });

  it("gives an attempt with no reason its own sentence, not a fragment", () => {
    expect(paymentDeclineOf({ ...declined, lastPaymentError: "no reason given" })?.line).toBe(
      "Your card payment did not go through, and no reason was given.",
    );
    expect(
      paymentDeclineOf({ ...declined, lastPaymentError: "no reason given", paymentFailureCount: 2 })
        ?.line,
    ).toBe("Your card payment did not go through twice, and no reason was given.");
  });
});

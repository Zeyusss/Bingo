// The provider boundary, tested from the case code's side: what each provider
// answers, and that the registry picks the one that owns the money. A case must
// never learn which provider paid it, so what is asserted here is the shape of the
// answer, not Stripe's or Paymob's details.

import { stripeWebhookOrderPaymentMethod } from "../helpers/stripe-order-payment-method";

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
}));

const {
  codProvider,
  handPayableWithoutRead,
  paymobProvider,
  resolveProvider,
  stripeProvider,
} = require("../../apps/order-service/src/utils/payment-provider");
const { processRefund } = require("../../apps/order-service/src/utils/processRefund");

const order = {
  id: "order-1",
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 80,
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("cash on delivery moves no money at a provider", () => {
  it("says so instead of claiming a refund", async () => {
    const result = await codProvider.refund({ order, idempotencyKey: "case-refund-1" });
    expect(result).toMatchObject({
      provider: "cod",
      answer: "manual",
      refunded: false,
      pending: false,
      manual: true,
    });
    expect(result.message).toMatch(/paid out by hand/);
    // The whole point: a cash order must never reach a card refund call.
    expect(processRefund).not.toHaveBeenCalled();
  });
});

describe("Paymob refuses until it exists", () => {
  it("throws with a reason rather than falling through to another provider", async () => {
    await expect(paymobProvider.refund({ order, idempotencyKey: "case-refund-1" })).rejects.toThrow(
      /not configured/,
    );
  });

  it("marks the throw as nothing sent, so the decision path cannot read it as an unreadable answer", async () => {
    // The flag is the whole contract between this provider and the decision path: without it a
    // Paymob order's refund was recorded as unverified, which tells an admin to reconcile with a
    // provider nobody called. A bare Error carries the message and nothing else.
    await expect(paymobProvider.refund({ order, idempotencyKey: "case-refund-1" })).rejects.toMatchObject({
      refundNotSent: true,
    });
  });
});

describe("the card provider is the refund path the service already has", () => {
  it("passes the amount and the key through, and reports what came back", async () => {
    processRefund.mockResolvedValue({ refunded: false, pending: true, message: "still pending" });
    const result = await stripeProvider.refund({
      order: { ...order, paymentMethod: "Stripe" },
      amountMinor: 25_00,
      idempotencyKey: "case-refund-abc",
    });
    expect(processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ id: "order-1" }),
      { amountMinor: 25_00, idempotencyKey: "case-refund-abc" },
    );
    expect(result).toEqual({
      provider: "stripe",
      answer: "pending",
      refunded: false,
      pending: true,
      message: "still pending",
    });
  });

  it("carries the reason out with a manual answer, because the case path branches on it", async () => {
    // The reason used to stop at this wrapper. Both of these arrive as `manual`, and they carry
    // opposite instructions: one may be asked again before anyone pays, the other may already have
    // a refund behind it. Dropping the field is what let a case record a hand payout with nobody
    // having read the provider.
    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-unreadable",
      message: "The payment provider could not be read, so no refund was sent.",
    });
    const unreadable = await stripeProvider.refund({
      order: { ...order, paymentMethod: "Stripe" },
      amountMinor: 50_00,
      idempotencyKey: "case-refund-unreadable",
    });
    expect(unreadable).toMatchObject({ answer: "manual", manual: true, manualReason: "provider-unreadable" });
    expect(handPayableWithoutRead(unreadable.manualReason)).toBe(false);

    processRefund.mockResolvedValue({
      refunded: false,
      pending: false,
      manual: true,
      manualReason: "provider-refused-send",
      message: "The provider refused this refund.",
    });
    const refusedSend = await stripeProvider.refund({
      order: { ...order, paymentMethod: "Stripe" },
      amountMinor: 50_00,
      idempotencyKey: "case-refund-refused",
    });
    expect(refusedSend).toMatchObject({ manualReason: "provider-refused-send" });
    // The other side: the provider answered and said no, so nothing moved and a person pays it.
    expect(handPayableWithoutRead(refusedSend.manualReason)).toBe(true);
  });
});

// The seam the money reviewer found. processRefund throws for a refund Stripe answered failed or
// canceled, so "did the call throw" cannot answer "did the provider say no": the case decision
// recorded a provider's answer as an unreadable provider, a state a person cannot act on. The
// wrapper carries the answer out as one of three words instead, and a throw is left meaning only
// that nobody knows.
describe("a provider answer carried out of the wrapper", () => {
  const cardOrder = { ...order, paymentMethod: "Credit Card", paymentIntentId: "pi_1" };
  const cardRequest = { order: cardOrder, amountMinor: 25_00, idempotencyKey: "case-refund-abc" };

  it("returns a failed refund as a refusal rather than letting the throw read as unknown", async () => {
    processRefund.mockRejectedValueOnce(
      Object.assign(new Error("Stripe answered refund failed for order order-1; the money was not returned."), {
        providerRefusal: "failed",
      }),
    );

    const result = await stripeProvider.refund(cardRequest);

    expect(result).toMatchObject({ provider: "stripe", answer: "refused", refusal: "failed", refunded: false, pending: false });
    expect(result.message).toMatch(/answered refund failed/);
  });

  it("keeps canceled as its own word, because the case log keeps which answer it was", async () => {
    processRefund.mockRejectedValueOnce(
      Object.assign(new Error("Stripe answered refund canceled for order order-1; the money was not returned."), {
        providerRefusal: "cancelled",
      }),
    );

    await expect(stripeProvider.refund(cardRequest)).resolves.toMatchObject({ answer: "refused", refusal: "cancelled" });
  });

  it("still throws when the call carried no answer, so the caller records it as unknown", async () => {
    // A timeout, a 500, a lost connection: the money may have moved with the answer. A wrapper that
    // turned every throw into a refusal would put "the provider said no" on a refund that landed.
    processRefund.mockRejectedValueOnce(new Error("ETIMEDOUT"));

    await expect(stripeProvider.refund(cardRequest)).rejects.toThrow("ETIMEDOUT");
  });

  it("throws on a result that answers nothing, rather than calling it a refusal", async () => {
    // The same lie as a throw with no marker, one line below it: a returned result that is none of
    // manual, refunded or pending used to read "refused", so a caller recorded that the provider said
    // no when the provider said nothing. Unreachable while `processRefund` returns three arms - and
    // exactly what a fourth arm would hit on the day it is added.
    processRefund.mockResolvedValueOnce({ refunded: false, pending: false, message: "no answer in here" });

    await expect(stripeProvider.refund(cardRequest)).rejects.toThrow(/no refund answer/i);
  });

  it("names the answers that moved the money or owe it", async () => {
    processRefund.mockResolvedValueOnce({ refunded: true, pending: false, message: "Stripe refund issued successfully." });
    await expect(stripeProvider.refund(cardRequest)).resolves.toMatchObject({ answer: "refunded", refunded: true });

    processRefund.mockResolvedValueOnce({ refunded: false, pending: false, manual: true, message: "a person has to send it" });
    await expect(stripeProvider.refund(cardRequest)).resolves.toMatchObject({ answer: "manual", manual: true });
  });
});

describe("which provider owns an order's money", () => {
  it.each([
    ["Cash on Delivery", "cod"],
    ["COD", "cod"],
    ["cash-on-delivery", "cod"],
    ["Paymob", "paymob"],
    ["Stripe", "stripe"],
    ["card", "stripe"],
  ])("%s goes to %s", (method, expected) => {
    const lookup = resolveProvider(method);
    expect(lookup.ok).toBe(true);
    if (lookup.ok) expect(lookup.provider.name).toBe(expected);
  });

  it("routes the Stripe webhook's stored payment method to Stripe", () => {
    expect(resolveProvider(stripeWebhookOrderPaymentMethod())).toEqual({ ok: true, provider: stripeProvider });
  });

  it("routes a mixed-case spelling of the Stripe webhook's stored payment method to Stripe", () => {
    const mixedCase = Array.from(stripeWebhookOrderPaymentMethod(), (char, index) =>
      index % 2 === 0 ? char.toUpperCase() : char.toLowerCase(),
    ).join("");
    expect(resolveProvider(mixedCase)).toEqual({ ok: true, provider: stripeProvider });
  });

  it.each(["", null, undefined])("refuses a blank or absent payment method (%s)", (method) => {
    expect(resolveProvider(method)).toMatchObject({
      ok: false,
      reason: "unknown_method",
      message: expect.stringContaining("no payment method recorded"),
    });
  });

  // The card arm is exact equality on the label the product writes, and these pin how wide
  // it is. Neither of these is a label this repo writes, and neither may reach Stripe: an arm
  // that matched on a substring would send a Paymob order to Stripe, which is money moving at
  // the wrong provider. The check that found the original bug widened the arm to
  // `method.includes("credit")` and every case stayed green, so this is the case that
  // constrains it.
  it.each(["credit note", "Credit Card (Paymob)"])(
    "refuses a label that contains the word but is not the label (%s)",
    (method) => {
      const lookup = resolveProvider(method);
      expect(lookup.ok).toBe(false);
      if (!lookup.ok) {
        expect(lookup.reason).toBe("unknown_method");
        expect(lookup.message).toContain(method);
      }
    },
  );

  it("refuses a method no provider handles, and says which one", () => {
    const lookup = resolveProvider("bank-transfer");
    expect(lookup.ok).toBe(false);
    if (!lookup.ok) {
      expect(lookup.reason).toBe("unknown_method");
      expect(lookup.message).toContain("bank-transfer");
    }
  });
});

// The payable set, both ways. Two reasons are the hand-payout route and four are not, and absence is
// not a fifth route: the cash provider states `no-provider` now, so a result with no reason at all
// is a provider that did not say why, and paying it by hand is the double-pay this reader exists to
// refuse. The set is written out here rather than inferred from the function, so a reason added to
// the vocabulary has to be placed on one side of the line by a person.
describe("handPayableWithoutRead", () => {
  it("pays the two reasons that need no read, and refuses the four that do", () => {
    expect(handPayableWithoutRead("no-provider")).toBe(true);
    expect(handPayableWithoutRead("provider-refused-send")).toBe(true);
    expect(handPayableWithoutRead("provider-unreadable")).toBe(false);
    expect(handPayableWithoutRead("provider-unreadable-permanent")).toBe(false);
    expect(handPayableWithoutRead("provider-partial")).toBe(false);
    expect(handPayableWithoutRead("provider-unattributable")).toBe(false);
  });

  it("refuses a result that carries no reason, which is what makes an omission fail closed", () => {
    expect(handPayableWithoutRead(undefined)).toBe(false);
    expect(handPayableWithoutRead(null)).toBe(false);
  });
});

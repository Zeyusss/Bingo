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
    expect(result).toEqual({ provider: "stripe", refunded: false, pending: true, message: "still pending" });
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

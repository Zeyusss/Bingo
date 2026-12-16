// A refund is sent with the figure its caller named, or it is not sent at all.
//
// The guard this file pins sits at the send, and it is keyed on the value the caller supplied
// rather than on what that value resolves to. The first cut tested the resolved figure, so a
// supplied amount nobody could price was replaced by the order's total before the test ran: NaN
// against a readable total called the provider for the whole order and reported success. Measured
// on the head this file was rewritten for.
//
// So the cases below are the supplied figures that must not reach the provider - zero, a fraction,
// NaN, Infinity, a negative - and the two that must: a positive whole figure, sent exactly as
// given, and no figure at all, which is how the whole-intent arms ask for the entire payment.
jest.mock("stripe", () => {
  const refunds = { create: jest.fn(), list: jest.fn() };
  const paymentIntents = { retrieve: jest.fn() };
  const StripeMock: any = jest.fn(() => ({ refunds, paymentIntents }));
  StripeMock.__refunds = refunds;
  StripeMock.__paymentIntents = paymentIntents;
  return { __esModule: true, default: StripeMock };
});
jest.mock("@packages/libs/stripe/client", () => ({ stripeClientOptions: () => ({}) }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  // Only methods the real logger has: a mock that offers `warn` lets a typo pass as a passing
  // suite (logger-mock-surface.spec.ts).
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import Stripe from "stripe";
import { processRefund } from "../../apps/order-service/src/utils/processRefund";

const refunds = (Stripe as any).__refunds as { create: jest.Mock; list: jest.Mock };
const intents = (Stripe as any).__paymentIntents as { retrieve: jest.Mock };

const paidCardOrder = {
  id: "o-zero-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_zero_1",
  total: 500,
};

describe("a refund whose figure cannot be sent", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    refunds.list.mockResolvedValue({ data: [] });
    intents.retrieve.mockResolvedValue({ transfer_data: null, application_fee_amount: 0 });
    refunds.create.mockResolvedValue({ id: "re_1", status: "succeeded" });
  });

  it("does not reach the provider for a supplied amount of zero", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: 0 });

    // Neither call: the question is not asked, so the refusal the row used to record cannot be
    // produced by a send that never happened.
    expect(refunds.list).not.toHaveBeenCalled();
    expect(refunds.create).not.toHaveBeenCalled();
    expect(result.refunded).toBe(false);
    expect(result.pending).toBe(false);
    expect(result.refusedAmount).toBe("not-positive");
    expect(result.message).toContain("not more than zero");
  });

  it("does not reach the provider for a supplied amount that is not a whole number of piastres", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: 0.4 });

    // Rounding this one to zero is what the first cut did, and it is the same defect one step
    // quieter: the figure that went out was not the figure the caller named. A supplied amount is
    // sent exactly as given or not at all.
    expect(refunds.list).not.toHaveBeenCalled();
    expect(refunds.create).not.toHaveBeenCalled();
    expect(result.refusedAmount).toBe("not-whole");
  });

  // The measurement this cut exists for. `amountMinor: NaN` used to fall through to the order's
  // total and ask the provider for the whole 500.00 with a success reported back, because the test
  // ran on the resolved figure instead of on the supplied one.
  it("does not turn a supplied amount it cannot price into the order's total", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: NaN });

    expect(refunds.create).not.toHaveBeenCalled();
    expect(refunds.list).not.toHaveBeenCalled();
    expect(result.refunded).toBe(false);
    expect(result.refusedAmount).toBe("unreadable");
    expect(result.message).toContain("cannot be priced");
  });

  // The reachable shape, as the live stack drove it: a total that parses and cannot be priced in
  // piastres. 1e308 is a number, and times 100 it is Infinity, so the figure a caller derives from
  // it is infinite. A total the ORM cannot read does not exist - Prisma refuses to load the row -
  // so this is what "no figure to send" actually looks like on a real row.
  it("does not send the infinite figure an overflowing total produces", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: Math.round(1e308 * 100) });

    expect(refunds.create).not.toHaveBeenCalled();
    expect(result.refusedAmount).toBe("unreadable");
  });

  it("does not send an infinite figure", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: Infinity });

    expect(refunds.create).not.toHaveBeenCalled();
    expect(result.refusedAmount).toBe("unreadable");
  });

  it("does not send a negative figure", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: -100 });

    expect(refunds.create).not.toHaveBeenCalled();
    expect(result.refusedAmount).toBe("not-positive");
  });

  // The control, and the case that fails if the guard is written as "always refuse": the same
  // order and the same door with money to move still asks and still sends, with the supplied
  // figure in the body rather than the order's total.
  it("asks the provider for a supplied amount above zero", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: 100 });

    expect(refunds.create).toHaveBeenCalledTimes(1);
    expect(refunds.create.mock.calls[0][0]).toMatchObject({ amount: 100, payment_intent: "pi_zero_1" });
    expect(result.refunded).toBe(true);
    expect(result.refusedAmount).toBeUndefined();
  });

  // The whole-intent arms pass no amount at all, and they must keep sending the whole payment: a
  // total of 0 is how they say "the entire intent", and the guard keys on a supplied amount.
  it("still sends the whole intent when no amount is supplied", async () => {
    const result = await processRefund({ ...paidCardOrder, total: 0 });

    expect(refunds.create).toHaveBeenCalledTimes(1);
    expect(refunds.create.mock.calls[0][0]).not.toHaveProperty("amount");
    expect(result.refunded).toBe(true);
  });

  // And an absent figure is still an absent figure when the total cannot be read: that arm asks
  // for the whole intent, which is a decision about the payment rather than a figure to price.
  it("still sends the whole intent when no amount is supplied and the total does not read", async () => {
    const result = await processRefund({ ...paidCardOrder, total: NaN });

    expect(refunds.create).toHaveBeenCalledTimes(1);
    expect(refunds.create.mock.calls[0][0]).not.toHaveProperty("amount");
    expect(result.refunded).toBe(true);
  });
});

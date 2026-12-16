// A refund that would move zero is not a refund, and the provider refuses it.
//
// The door that can price a send at zero is the cancellation's: its figure is the order total less
// what settled, and orderTotalMinor reads an absent total as 0 and returns NaN for one it cannot
// parse. The guard in processRefund is the funnel every caller passes, so these cases drive the
// send itself rather than one route: a supplied amount of zero, and one that rounds to zero, must
// not reach the provider at all - not the refund list, and not the create.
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
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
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

describe("a refund that would move zero", () => {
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
    expect(result.message).toContain("zero");
  });

  it("does not reach the provider for an amount that rounds to zero", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: 0.4 });

    expect(refunds.create).not.toHaveBeenCalled();
    expect(result.refunded).toBe(false);
  });

  // The control, and the case that fails if the guard is written as "always refuse": the same
  // order and the same door with money to move still asks and still sends, with the supplied
  // figure in the body rather than the order's total.
  it("asks the provider for a supplied amount above zero", async () => {
    const result = await processRefund(paidCardOrder, { amountMinor: 100 });

    expect(refunds.create).toHaveBeenCalledTimes(1);
    expect(refunds.create.mock.calls[0][0]).toMatchObject({ amount: 100, payment_intent: "pi_zero_1" });
    expect(result.refunded).toBe(true);
  });

  // The whole-intent arms pass no amount at all, and they must keep sending the whole payment:
  // a total of 0 is how they say "the entire intent", and the guard keys on a supplied amount.
  it("still sends the whole intent when no amount is supplied", async () => {
    const result = await processRefund({ ...paidCardOrder, total: 0 });

    expect(refunds.create).toHaveBeenCalledTimes(1);
    expect(refunds.create.mock.calls[0][0]).not.toHaveProperty("amount");
    expect(result.refunded).toBe(true);
  });
});

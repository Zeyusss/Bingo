// A check must not send money.
//
// refundAlreadyIssued's repair arm is a real second refunds.create, keyed separately from the send
// it is asked about. It used to be on by default, so the two callers that reach this question from
// an error path - the cancellation door's catch and the refund sweep - could issue a second refund
// on a row whose first send may already have landed, under a key of its own. These cases pin the
// flip: the check answers, and only a caller that says { repair: true } makes it send.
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
import { processRefund, refundAlreadyIssued } from "../../apps/order-service/src/utils/processRefund";

const refunds = (Stripe as any).__refunds as { create: jest.Mock; list: jest.Mock };
const intents = (Stripe as any).__paymentIntents as { retrieve: jest.Mock };

const order = { id: "o-repair-1", paymentMethod: "Credit Card", paymentIntentId: "pi_repair_1", total: 500 };

const failedAttempt = { id: "re_failed_1", status: "failed", amount: 50000, metadata: { orderId: order.id } };

describe("a refund check that finds only failed attempts", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    intents.retrieve.mockResolvedValue({ transfer_data: null, application_fee_amount: 0 });
    refunds.create.mockResolvedValue({ id: "re_new", status: "succeeded" });
  });

  it("answers not-issued and sends nothing when the caller did not ask for a repair", async () => {
    refunds.list.mockResolvedValue({ data: [failedAttempt] });

    const answer = await refundAlreadyIssued(order);

    expect(answer).toBe("not-issued");
    expect(refunds.create).not.toHaveBeenCalled();
  });

  // The shape the live stack verifier drove: the send fails, and the error path asks this question
  // next. The provider must see exactly one create for the whole request.
  it("calls the provider once across a failed send and the check that follows it", async () => {
    refunds.list.mockResolvedValueOnce({ data: [] });
    refunds.create.mockRejectedValueOnce(
      Object.assign(new Error("An error occurred with our connection to Stripe."), {
        type: "StripeAPIError",
        statusCode: 500,
      }),
    );

    await processRefund(order).catch(() => undefined);
    expect(refunds.create).toHaveBeenCalledTimes(1);

    // The provider now holds the failed attempt, which is what made the old default send again.
    refunds.list.mockResolvedValueOnce({ data: [failedAttempt] });
    const answer = await refundAlreadyIssued(order);

    expect(answer).toBe("not-issued");
    expect(refunds.create).toHaveBeenCalledTimes(1);
  });

  it("never sends, whatever the caller passes, because the repair block is deleted", async () => {
    // Two failed attempts, which is the state the old repair arm existed for. The second argument
    // is gone from the signature, so there is nothing a caller can pass to make this question send;
    // the assertion is that the module derives no repair key at all.
    refunds.list.mockResolvedValue({ data: [failedAttempt, { ...failedAttempt, id: "re_failed_2" }] });

    const answer = await refundAlreadyIssued(order);

    expect(answer).toBe("not-issued");
    expect(refunds.create).not.toHaveBeenCalled();
  });
});

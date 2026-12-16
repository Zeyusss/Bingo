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
  // Only the methods the real logger has: `warning`, not `warn`. A mock with a method the logger
  // does not have lets a typo pass as a passing suite, which is what logger-mock-surface.spec.ts
  // exists to catch.
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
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

describe("the key a send falls back to", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    intents.retrieve.mockResolvedValue({ transfer_data: null, application_fee_amount: 0 });
    refunds.list.mockResolvedValue({ data: [] });
    refunds.create.mockResolvedValue({ id: "re_new", status: "succeeded" });
  });

  const keysSent = () => refunds.create.mock.calls.map((call: any[]) => call[1].idempotencyKey);

  // Two different promises on one order: a case decided part of it, and the row is re-queued for the
  // rest. Under a key naming only the order the provider answers the second send with the first
  // refund and the second amount never leaves.
  it("names the figure, so two different refunds on one order are two requests", async () => {
    await processRefund(order, { amountMinor: 10000 });
    await processRefund(order, { amountMinor: 25000 });

    expect(keysSent()).toEqual([
      "pending-request:o-repair-1:pi_repair_1:10000:0",
      "pending-request:o-repair-1:pi_repair_1:25000:0",
    ]);
  });

  // The other half of the promise: a retry of one promise must be the same request, which is what
  // makes the sweep's backoff safe.
  it("keeps one key across a retry of the same promise", async () => {
    await processRefund(order, { amountMinor: 10000 });
    await processRefund(order, { amountMinor: 10000 });

    const keys = keysSent();
    expect(keys[0]).toBe(keys[1]);
  });

  // A key without the order in it is unique per pair of figures only, so two orders refunding the
  // same amount collide inside the provider's idempotency window.
  it("keeps two orders with the same figures apart", async () => {
    await processRefund(order, { amountMinor: 10000 });
    await processRefund({ ...order, id: "o-repair-2", paymentIntentId: "pi_repair_2" }, { amountMinor: 10000 });

    const keys = keysSent();
    expect(keys[0]).toContain("o-repair-1");
    expect(keys[1]).toContain("o-repair-2");
    expect(keys[0]).not.toBe(keys[1]);
  });

  // The blind spot every other case had: one send per order. The replaced-session arm refunds the old
  // payment under the order id, and a later cancellation refunds the new payment under the same order
  // id with the same total and the same settled figure. Without the intent in the key those two are
  // one request - the per-order key this cut exists to remove, one field longer - and the provider
  // refuses the second as a reused key with a different payment_intent.
  it("keeps two payments on one order apart", async () => {
    await processRefund(order, { amountMinor: 50000 });
    await processRefund({ ...order, paymentIntentId: "pi_repair_2" }, { amountMinor: 50000 });

    const keys = keysSent();
    expect(keys[0]).toContain("pi_repair_1");
    expect(keys[1]).toContain("pi_repair_2");
    expect(keys[0]).not.toBe(keys[1]);
  });

  // The two cases together prove the whole-intent branch is keyed on what the caller supplied, not
  // on what the resolved figure happened to be. This one is the discriminating case: the order's
  // total reads as money, so `amount` is 50000 and a test on the resolved figure would key the
  // total, while a test on the supplied amount keys the whole intent.
  it("names the order's share when the caller names no amount but the total reads", async () => {
    await processRefund(order);

    // The body carries the order's total, so the key names it: a send of 50000 keyed "whole-intent"
    // would describe a request nobody made. The pair is asserted together for that reason.
    expect(refunds.create.mock.calls[0][0]).toMatchObject({ amount: 50000 });
    expect(keysSent()[0]).toBe("pending-request:o-repair-1:pi_repair_1:50000:0");
  });

  // The other half: on a total that does not read, the resolved figure is null and a predicate on
  // the resolved value would still have to be the right one to reach the same answer.
  it("says whole-intent when the total does not read either", async () => {
    await processRefund({ ...order, total: 0 });

    const keys = keysSent();
    expect(keys[0]).toBe("pending-request:o-repair-1:pi_repair_1:whole-intent:0");
    expect(refunds.create.mock.calls[0][0]).not.toHaveProperty("amount");
  });
});

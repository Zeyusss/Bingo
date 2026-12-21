// Row 836: a keep-the-money decision completes the order and pays the seller, and the only
// thing it asked about the payment was whether a payment intent existed. An intent that was
// created and then declined, or left in requires_action by an abandoned 3-D Secure challenge,
// keeps its id - so both completed as Paid for money nobody took.
//
// These cases are the provider question and the refusal that follows it. The refusal cases
// assert what did NOT happen as well as what did: no completion, so no status change and no
// seller payout. A guard that records a refusal and pays the seller anyway is the failure
// mode this row exists for.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn() },
    case_events: { create: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
// The provider answers are stubbed per case; the real module is exercised in its own block
// below, so a guard that stopped calling it would still be caught here.
jest.mock("../../apps/order-service/src/utils/payment-capture", () => ({
  captureStateAtProvider: jest.fn(),
}));
const completeOrders = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn() }, refunds: { list: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...args: any[]) => completeOrders(...args),
}));

import prisma from "@packages/libs/prisma";
import { captureStateAtProvider } from "../../apps/order-service/src/utils/payment-capture";
import { completeTheOrderTheCaseKept } from "../../apps/order-service/src/utils/case-decision";

const db = prisma as any;
const capture = captureStateAtProvider as jest.Mock;
const NOW = new Date("2026-12-08T12:00:00.000Z");

const order = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "pending_payment",
  userId: "buyer-1",
  paymentIntentId: "pi_declined",
  paymentMethod: "Credit Card",
  total: 450,
  ...over,
});

const run = async (row: Record<string, any> = order()) => {
  db.orders.findUnique.mockResolvedValue(row);
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
  db.case_events.create.mockResolvedValue({});
  await completeTheOrderTheCaseKept({ orderId: "order-1", caseId: "case-1", now: NOW });
};

const refusals = () =>
  db.case_events.create.mock.calls.map((call: any[]) => String(call[0]?.data?.note ?? ""));

beforeEach(() => {
  jest.clearAllMocks();
  completeOrders.mockResolvedValue([{ id: "order-1" }]);
});

describe("the completion asks the provider what became of the payment", () => {
  it("refuses an intent the provider does not report as succeeded, and pays nobody", async () => {
    capture.mockResolvedValue("not-captured");
    await run();

    // The line itself: the completion did not run, so nothing wrote Paid and nothing paid
    // the seller. Both are asserted because either one alone can be true of a broken guard.
    expect(completeOrders).not.toHaveBeenCalled();
    const statusWrites = db.orders.updateMany.mock.calls.filter(
      (call: any[]) => call?.[0]?.data?.status === "Paid",
    );
    expect(statusWrites).toEqual([]);
    // And the operator is told why, on the case, in the row the screen reads.
    expect(db.case_events.create).toHaveBeenCalledTimes(1);
    expect(db.case_events.create.mock.calls[0][0].data.kind).toBe("completion_refused");
    // Row 1189: the stamp is written with its kind in the same update, which is what the
    // clear route's capture guard reads instead of the sentence.
    const stamp = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((arg: any) => arg?.data?.needsReconciliationAt);
    expect(stamp?.data?.reconciliationKind).toBe("completion_refused");
    expect(refusals()[0]).toContain("never taken");
    // The question was asked about this order and not about an empty row. A call that
    // passed nulls would refuse every completion in production for a reason this case
    // would still be happy with, because a refusal happened either way.
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0]).toMatchObject({
      id: "order-1",
      paymentIntentId: "pi_declined",
      paymentMethod: "Credit Card",
    });
  });

  it("refuses an order that carries no intent, in words that do not claim the provider answered", async () => {
    // Row 1301. The same state used to be "not-captured", and the case event said the provider
    // "does not report its intent as succeeded" - about an order that has no intent and was never
    // asked. The refusal is the same decision (no sale), on a true premise.
    capture.mockResolvedValue("no-intent");
    await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.case_events.create).toHaveBeenCalledTimes(1);
    expect(db.case_events.create.mock.calls[0][0].data.kind).toBe("completion_refused");
    const sentence = refusals()[0];
    expect(sentence).toContain("no payment intent");
    expect(sentence).not.toContain("does not report its intent as succeeded");
  });

  it("refuses when the provider could not be read, rather than completing on a guess", async () => {
    capture.mockResolvedValue("unknown");
    await run();

    expect(completeOrders).not.toHaveBeenCalled();
    // Nothing wrote a status. The refusal now stamps the order for a person (row 1184), so
    // "no write at all" stopped being true here; what must stay true is that no write moved
    // the order out of the state it was read in.
    const statusWrites = db.orders.updateMany.mock.calls.filter(
      (call: any[]) => call?.[0]?.data?.status !== undefined,
    );
    expect(statusWrites).toEqual([]);
    expect(refusals()[0]).toContain("could not be read");
  });

  it("refuses a Paymob order by naming the rail, not by claiming an outage", async () => {
    capture.mockResolvedValue("not-supported");
    await run(order({ paymentIntentId: "pm_1", paymentMethod: "paymob" }));

    expect(completeOrders).not.toHaveBeenCalled();
    expect(refusals()[0]).toContain("Paymob");
    expect(refusals()[0]).toContain("not implemented");
    // The sentence must not read as a failed read, which is the state next door.
    expect(refusals()[0]).not.toContain("could not be read");
  });

  it("completes when the provider reports the payment succeeded", async () => {
    capture.mockResolvedValue("captured");
    await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    const [orders, , data] = completeOrders.mock.calls[0];
    expect(orders[0].id).toBe("order-1");
    expect(data.status).toBe("Paid");
    expect(db.case_events.create).not.toHaveBeenCalled();
  });

  // Cash on delivery does not reach this function at all: those orders are created
  // Pending, and the status guard above refuses them before the intent check. The carve-out
  // that matters is in the provider question itself, proved in the block below.

  it("still refuses an order with no intent at all, before the provider is asked", async () => {
    capture.mockResolvedValue("captured");
    await run(order({ paymentIntentId: null }));

    expect(capture).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
    expect(refusals()[0]).toContain("no payment intent");
  });
});

describe("the provider question itself", () => {
  const stripe = () => require("../../apps/order-service/src/controllers/order/shared").stripe;

  it("reads only succeeded as captured", async () => {
    const { captureStateAtProvider: real } =
      jest.requireActual("../../apps/order-service/src/utils/payment-capture");
    for (const [status, expected] of [
      ["succeeded", "captured"],
      ["requires_action", "not-captured"],
      ["requires_capture", "not-captured"],
      ["processing", "not-captured"],
      ["canceled", "not-captured"],
    ] as const) {
      stripe().paymentIntents.retrieve.mockResolvedValue({ status });
      expect(await real({ paymentMethod: "Credit Card", paymentIntentId: "pi_1" })).toBe(expected);
    }
  });

  it("answers no-intent for a card order that carries no intent, without asking the provider", async () => {
    // Row 1301: this answered "not-captured", and every refusal built on it then reported what the
    // provider said about an intent this order does not have. The state is its own and the provider
    // is not called at all.
    const { captureStateAtProvider: real } =
      jest.requireActual("../../apps/order-service/src/utils/payment-capture");
    stripe().paymentIntents.retrieve.mockClear();
    expect(await real({ paymentMethod: "Credit Card", paymentIntentId: null })).toBe("no-intent");
    expect(stripe().paymentIntents.retrieve).not.toHaveBeenCalled();
  });

  it("answers unknown when the provider throws, so the caller refuses", async () => {
    const { captureStateAtProvider: real } =
      jest.requireActual("../../apps/order-service/src/utils/payment-capture");
    stripe().paymentIntents.retrieve.mockRejectedValue(new Error("network"));
    expect(await real({ paymentMethod: "stripe", paymentIntentId: "pi_1" })).toBe("unknown");
  });

  it("does not ask Stripe about cash or about Paymob", async () => {
    const { captureStateAtProvider: real } =
      jest.requireActual("../../apps/order-service/src/utils/payment-capture");
    stripe().paymentIntents.retrieve.mockClear();
    expect(await real({ paymentMethod: "Cash on Delivery", paymentIntentId: null })).toBe(
      "not-applicable",
    );
    // Its own state, not "unknown": nothing failed to be read, the question has no
    // implementation for this rail.
    expect(await real({ paymentMethod: "paymob", paymentIntentId: "pm_1" })).toBe("not-supported");
    expect(stripe().paymentIntents.retrieve).not.toHaveBeenCalled();
  });
});

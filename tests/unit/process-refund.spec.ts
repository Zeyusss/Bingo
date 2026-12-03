// Refunds: the provider call carries an idempotency key per order, so repeating it cannot refund twice.
const create = jest.fn().mockResolvedValue({ id: "re_1" });
const list = jest.fn();
jest.mock("stripe", () => class StripeMock { refunds = { create, list }; }, { virtual: true });

import { processRefund, refundAlreadyIssued } from "../../apps/order-service/src/utils/processRefund";

beforeEach(() => {
  create.mockClear();
  list.mockReset();
});

it("sends an idempotency key derived from the order id", async () => {
  const result = await processRefund({ id: "order-1", paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 10 });
  expect(result.refunded).toBe(true);
  expect(create).toHaveBeenCalledWith({ payment_intent: "pi_1", amount: 1000 }, { idempotencyKey: "order-refund-order-1" });
});

it("does not call the provider for cash on delivery or a missing payment intent", async () => {
  expect((await processRefund({ id: "o", paymentMethod: "Cash on Delivery", paymentIntentId: null, total: 1 })).refunded).toBe(false);
  expect((await processRefund({ id: "o", paymentMethod: "Credit Card", paymentIntentId: null, total: 1 })).refunded).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

describe("refundAlreadyIssued", () => {
  const order = { id: "order-9", paymentMethod: "Credit Card", paymentIntentId: "pi_9" };

  it("is true when a refund succeeded or is pending", async () => {
    list.mockResolvedValue({ data: [{ id: "re_1", status: "succeeded" }] });
    expect(await refundAlreadyIssued(order)).toBe(true);
    list.mockResolvedValue({ data: [{ id: "re_1", status: "pending" }] });
    expect(await refundAlreadyIssued(order)).toBe(true);
  });

  it("is false when the provider has no refund at all", async () => {
    list.mockResolvedValue({ data: [] });
    expect(await refundAlreadyIssued(order)).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it("retries with a fresh key when every refund on record failed", async () => {
    list.mockResolvedValue({ data: [{ id: "re_1", status: "failed" }] });
    expect(await refundAlreadyIssued(order)).toBe(true);
    expect(create).toHaveBeenCalledWith(
      { payment_intent: "pi_9" },
      { idempotencyKey: "order-refund-repair-order-9-1" },
    );
  });

  it("is null when the retry also fails or the provider cannot be asked", async () => {
    list.mockResolvedValue({ data: [{ id: "re_1", status: "failed" }] });
    create.mockRejectedValueOnce(new Error("still down"));
    expect(await refundAlreadyIssued(order)).toBe(null);
    list.mockRejectedValueOnce(new Error("provider down"));
    expect(await refundAlreadyIssued(order)).toBe(null);
  });
});

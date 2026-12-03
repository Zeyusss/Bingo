// Refunds: the provider call carries an idempotency key per order, so repeating it cannot refund twice.
const create = jest.fn().mockResolvedValue({ id: "re_1" });
jest.mock("stripe", () => class StripeMock { refunds = { create }; }, { virtual: true });

import { processRefund } from "../../apps/order-service/src/utils/processRefund";

beforeEach(() => create.mockClear());

it("sends an idempotency key derived from the order id", async () => {
  const result = await processRefund({ id: "order-1", paymentMethod: "Credit Card", paymentIntentId: "pi_1", total: 10 });
  expect(result.refunded).toBe(true);
  expect(create).toHaveBeenCalledWith({ payment_intent: "pi_1" }, { idempotencyKey: "order-refund-order-1" });
});

it("does not call the provider for cash on delivery or a missing payment intent", async () => {
  expect((await processRefund({ id: "o", paymentMethod: "Cash on Delivery", paymentIntentId: null, total: 1 })).refunded).toBe(false);
  expect((await processRefund({ id: "o", paymentMethod: "Credit Card", paymentIntentId: null, total: 1 })).refunded).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

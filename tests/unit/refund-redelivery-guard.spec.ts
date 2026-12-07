// Row 561: a manual resend of payment_intent.succeeded more than 24 hours later finds
// the orders already Cancelled, refunds a total of 0 - which processRefund reads as
// the full intent - under an idempotency key Stripe has expired, and pays the buyer
// again. The provider already holds the settled fact; these cases pin that it is read
// before the refund, and only where a redelivery can be told apart from a first run.
const mockRetrieve = jest.fn();
jest.mock(
  "stripe",
  () =>
    class {
      paymentIntents = { retrieve: (...args: any[]) => mockRetrieve(...args) };
    },
  { virtual: true },
);
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn() },
    notifications: { create: jest.fn() },
    stock_reservations: { count: jest.fn().mockResolvedValue(0) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
const mockRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...args: any[]) => mockRefund(...args),
}));

import prisma from "@packages/libs/prisma";
import { handlePaidOrderCannotComplete } from "../../apps/order-service/src/controllers/order/shared";

const db = prisma as any;

const details = {
  sessionId: "cs_1",
  paymentReference: "pi_1",
  userId: "user-1",
  productId: "product-1",
  reason: "out-of-stock" as const,
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.updateMany.mockResolvedValue({ count: 0 });
  mockRefund.mockResolvedValue({ refunded: true, message: "ok" });
});

describe("a redelivery of a paid session that cannot complete", () => {
  it("does not refund again when the provider says the money is already back", async () => {
    mockRetrieve.mockResolvedValue({ amount: 20000, amount_refunded: 20000 });
    await handlePaidOrderCannotComplete(details);

    expect(mockRetrieve).toHaveBeenCalledWith("pi_1");
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it("still refunds when only part of the intent came back", async () => {
    mockRetrieve.mockResolvedValue({ amount: 20000, amount_refunded: 5000 });
    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).toHaveBeenCalled();
  });

  it("does not refund when the payment cannot be read", async () => {
    mockRetrieve.mockRejectedValue(new Error("stripe is unreachable"));
    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).not.toHaveBeenCalled();
  });

  it("treats a failed order read the same way, because it looks like no orders", async () => {
    // The findMany's catch turns a database error into an empty list, so this
    // reaches the same guard: read the payment, and refund nothing on a guess.
    db.orders.findMany.mockRejectedValue(new Error("mongo is down"));
    mockRetrieve.mockResolvedValue({ amount: 20000, amount_refunded: 20000 });
    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).not.toHaveBeenCalled();
  });

  it("does not read the payment at all when there are orders to close", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 200, status: "pending_payment", items: [{ productId: "product-1", quantity: 1 }] },
    ]);
    await handlePaidOrderCannotComplete(details);

    expect(mockRetrieve).not.toHaveBeenCalled();
    expect(mockRefund).toHaveBeenCalled();
  });
});

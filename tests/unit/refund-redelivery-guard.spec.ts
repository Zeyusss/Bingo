// Row 561: a manual resend of payment_intent.succeeded more than 24 hours later finds
// the orders already Cancelled, refunds a total of 0 - which processRefund reads as
// the full intent - under an idempotency key Stripe has expired, and pays the buyer
// again. The provider already holds the settled fact; these cases pin that it is read
// before the refund, and only where a redelivery can be told apart from a first run.
import { transactionView } from "../helpers/interactive-transaction-fixture";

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
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    $transaction: jest.fn(),
    orders: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
      // The event writer reads the row before the claim, to fold its state snapshot.
      findUnique: jest.fn().mockResolvedValue({ stateVersion: 1, stateProjection: null }),
    },
    notifications: { create: jest.fn() },
    // The redelivery path reads this before it touches the provider: a row here
    // owns the session's money.
    refund_obligations: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockResolvedValue({ id: "ob1" }),
    },
    stock_reservations: { count: jest.fn().mockResolvedValue(0) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
const mockRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...args: any[]) => mockRefund(...args),
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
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

  it("names the session's one order when the open-order query finds none", async () => {
    // The redelivery shape: the query for orders to close looks only at open ones, so it returns
    // none on a session whose orders are all closed. The session still holds one order and the
    // refund is that order's money, so the id names it rather than the session - which is what
    // lets a reader attribute the refund at all.
    db.orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "o1", total: 300, refundStatus: "pending", refundedMinor: 30000 },
      ]);
    mockRetrieve.mockResolvedValue({ amount: 20000, amount_refunded: 5000 });

    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).toHaveBeenCalledWith(
      expect.objectContaining({ id: "o1" }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  it("keeps the session-shaped id when the session holds more than one order", async () => {
    // A whole-payment refund on a session that spread the payment over two orders belongs to
    // neither of them, and naming one would attribute the money to an order it may not have paid
    // for. That session keeps the id this arm has always sent.
    db.orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "o1", total: 150, refundStatus: "pending", refundedMinor: 0 },
        { id: "o2", total: 150, refundStatus: "pending", refundedMinor: 0 },
      ]);
    mockRetrieve.mockResolvedValue({ amount: 20000, amount_refunded: 5000 });

    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).toHaveBeenCalledWith(
      expect.objectContaining({ id: "out-of-stock-cs_1" }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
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

  it("does not refund when every order on the session records its money as back", async () => {
    db.orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "o1", total: 120, refundStatus: "refunded", refundedMinor: 12000 },
        { id: "o2", total: 80, refundStatus: "refunded", refundedMinor: 8000 },
      ]);
    await handlePaidOrderCannotComplete(details);

    expect(mockRetrieve).not.toHaveBeenCalled();
    expect(mockRefund).not.toHaveBeenCalled();
  });

  it("still refunds when one order on the session has not settled", async () => {
    db.orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "o1", total: 120, refundStatus: "refunded", refundedMinor: 12000 },
        { id: "o2", total: 80, refundStatus: null, refundedMinor: null },
      ]);
    mockRetrieve.mockResolvedValue({ amount: 20000, amount_refunded: 12000 });
    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).toHaveBeenCalledTimes(1);
  });

  it("does not treat a pending refund as settled, even though the amount is written", async () => {
    // refundRecord writes refundedMinor in full with status "pending" when the
    // provider did not confirm, so the amount alone is not evidence the money
    // moved; the retry has to stay reachable.
    db.orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "o1", total: 120, refundStatus: "pending", refundedMinor: 12000 },
      ]);
    mockRetrieve.mockResolvedValue({ amount: 12000, amount_refunded: 0 });
    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).toHaveBeenCalledTimes(1);
  });

  it("names the session's only order without closing it, though the open-orders query excluded it", async () => {
    db.orders.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: "o9", total: 500, status: "Cancelled", refundStatus: null, refundedMinor: null },
      ]);
    mockRetrieve.mockResolvedValue({ amount: 50000, amount_refunded: 0 });
    await handlePaidOrderCannotComplete(details);

    expect(mockRefund).toHaveBeenCalledTimes(1);
    // The session holds this one order and the refund is that payment's money, so the id names it
    // even though the open-orders query excluded it - that query decides what this run CLOSES, and
    // the assertions below still hold it to closing nothing. What the id buys is attribution: a
    // refund that reached the provider is found by an order-id match on the next attempt.
    expect(mockRefund.mock.calls[0][0]).toMatchObject({
      id: "o9",
      total: 0,
    });
    expect(db.orders.updateMany).not.toHaveBeenCalled();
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

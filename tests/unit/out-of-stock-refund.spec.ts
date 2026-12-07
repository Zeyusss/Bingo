// The webhook reaches the out-of-stock refund from two places: a session still
// pending payment, and one the lifecycle cron had already abandoned but Stripe
// charged anyway. Looking only for pending_payment in the abandoned case found
// nothing to close, so no refundStatus was written and the buyer never heard.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }), updateMany: jest.fn() },
    products: { findUnique: jest.fn(), updateMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    // The held branch records what it owes so the record outlives Stripe's
    // retries; a run that refunds never reaches it.
    refund_obligations: {
      upsert: jest.fn().mockResolvedValue({ id: "ob1" }),
      findUnique: jest.fn().mockResolvedValue(null),
      // The guard drains a held row that no decision is left to drain, so the
      // double has to answer the claim and the stamp.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    order_cases: { findMany: jest.fn().mockResolvedValue([]) },
    notifications: { create: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
const processRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
}));

import prisma from "@packages/libs/prisma";
import { sendEmail } from "@packages/mail";
import { handlePaidOrderCannotComplete } from "../../apps/order-service/src/controllers/order/shared";

const db = prisma as any;
const mail = sendEmail as any;

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([
    { id: "o1", total: 120, status: "pending_payment", items: [{ productId: "p1", quantity: 2 }] },
    { id: "o2", total: 80, status: "pending_payment", items: [{ productId: "p2", quantity: 1 }] },
  ]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.findUnique.mockResolvedValue({ title: "Blue kettle" });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.users.findUnique.mockResolvedValue({ name: "Zeyad", email: "z@example.com" });
  // No obligation unless a test writes one: an obligation is what makes a
  // redelivery ack instead of refunding.
  db.refund_obligations.findUnique.mockResolvedValue(null);
  processRefund.mockResolvedValue({ refunded: true, message: "refunded" });
});

const details = {
  productId: "p1",
  sessionId: "session-1",
  paymentReference: "pi_1",
  userId: "user-1",
};

describe("handlePaidOrderCannotComplete", () => {
  it("closes abandoned orders, not just pending ones", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "abandoned", items: [{ productId: "p1", quantity: 2 }] },
      { id: "o2", total: 80, status: "abandoned", items: [{ productId: "p2", quantity: 1 }] },
    ]);
    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(db.orders.findMany).toHaveBeenCalledWith({
      where: { sessionId: "session-1", status: { in: ["abandoned"] } },
      select: {
        id: true,
        total: true,
        status: true,
        paymentMethod: true,
        fundsFrozenAt: true,
        openCaseId: true,
        items: { select: { productId: true, quantity: true } },
      },
    });
    // Each order is claimed on its own status, so only the run that closes an
    // order releases its stock.
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "o1", status: "abandoned" },
      data: {
        status: "Cancelled",
        refundStatus: "refunded",
        refundedMinor: 120_00,
        // Settled: the reservation and its note do not outlive the refund.
        refundOwedMinor: null,
        refundNote: null,
        paymentIntentId: "pi_1",
      },
    });
    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "o2", status: "abandoned" },
      data: {
        status: "Cancelled",
        refundStatus: "refunded",
        refundedMinor: 80_00,
        // Settled: the reservation and its note do not outlive the refund.
        refundOwedMinor: null,
        refundNote: null,
        paymentIntentId: "pi_1",
      },
    });
  });

  it("refunds nothing and closes nothing while a case holds the money", async () => {
    // The refund covers the whole session in one provider call, so one held order
    // stops the run: paying here would sit outside the case's refund key and the
    // case's decision would pay the buyer a second time.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Credit Card", fundsFrozenAt: new Date(), openCaseId: "case-1" },
    ]);
    db.users.findFirst.mockResolvedValue({ id: "admin-1" });

    await handlePaidOrderCannotComplete(details);

    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    // The obligation is the only thing this branch writes, keyed on the session
    // so a redelivery rewrites the same row instead of a second one.
    expect(db.refund_obligations.upsert).toHaveBeenCalledWith({
      where: { sessionId: "session-1" },
      create: {
        sessionId: "session-1",
        orderIds: ["o1"],
        paymentReference: "pi_1",
        refundKey: expect.any(String),
        amountMinor: 12_000,
        reason: expect.any(String),
      },
      update: {},
    });
    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: "An out-of-stock refund is held by a case",
        message: expect.stringContaining("o1"),
        receiverId: "admin-1",
      }),
    });
    // The buyer is told nothing here: no refund happened, and a "refunded" notice
    // would be a lie the case's decision has not made true yet.
    expect(mail).not.toHaveBeenCalled();
  });

  it("acks a redelivery on a drained obligation without draining anything again", async () => {
    // The drain closed this session's orders into refundStatus "pending" and the
    // settle job pays them one by one. The redelivery finds nothing open to close
    // and would refund the whole intent on top, under a key that matches no order.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "Cancelled", refundStatus: "pending" },
      { id: "o3", total: 80, status: "Cancelled", refundStatus: "refunded" },
    ]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "drained" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
    // A drained row is the settled answer: nothing is drained a second time.
    expect(db.refund_obligations.updateMany).not.toHaveBeenCalled();
  });

  it("drains a held obligation that no decision is left to drain, then acks", async () => {
    // The race: the decision committed and cleared its mark before this delivery
    // wrote the row, so the row is held and no decision will ever drain it. The
    // redelivery is the last thing that will look at the session.
    db.orders.findMany
      // The guard's own read: the decided order is closed, the other is still open.
      .mockResolvedValueOnce([
        { id: "o1", total: 120, status: "Cancelled", refundStatus: "refunded" },
        { id: "o2", total: 80, status: "pending_payment" },
      ])
      // The drain's candidates, then what it finds still held: nothing.
      .mockResolvedValueOnce([{ id: "o2" }])
      .mockResolvedValueOnce([]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
    // The session's other order is closed with its refund queued, and the row is
    // stamped drained rather than left held for a decision that will not come.
    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "Cancelled", refundStatus: "pending" }),
      }),
    );
    expect(db.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "drained", drainOutcome: "drained" }),
      }),
    );
  });

  it("does not ack while another case still holds an order of the session", async () => {
    db.orders.findMany
      .mockResolvedValueOnce([{ id: "o1", total: 120, status: "pending_payment" }])
      .mockResolvedValueOnce([])
      // Something in the session is still held by a case, so its decision is the
      // drain that will come.
      .mockResolvedValueOnce([{ openCaseId: "case-9", fundsFrozenAt: new Date() }]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("held");
    expect(processRefund).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("acks when the drain finds nothing left to close and nothing held", async () => {
    db.orders.findMany
      .mockResolvedValueOnce([{ id: "o1", total: 120, status: "pending_payment" }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    db.refund_obligations.findUnique.mockResolvedValue({ id: "ob1", status: "held" });

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
    expect(db.refund_obligations.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "drained", drainOutcome: "nothing_owed" }),
      }),
    );
  });

  it("fails closed when the obligation cannot be read", async () => {
    // A read that failed cannot tell a row from no row, and "no row" is the answer
    // that refunds the whole intent. So it answers "unread", which is not the value
    // the caller acks: the event is left for Stripe to redeliver.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "Cancelled", refundStatus: "pending" },
    ]);
    db.refund_obligations.findUnique.mockRejectedValue(new Error("mongo down"));

    const result = await handlePaidOrderCannotComplete(details);

    expect(result).toBe("unread");
    expect(result).not.toBe("refunded");
    expect(processRefund).not.toHaveBeenCalled();
  });

  it("refunds normally when the freeze was released", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Credit Card", fundsFrozenAt: null, openCaseId: null },
    ]);
    await handlePaidOrderCannotComplete(details);
    expect(processRefund).toHaveBeenCalled();
    expect(db.orders.updateMany).toHaveBeenCalled();
  });

  it("refunds through the order's own payment method, never an assumed one", async () => {
    // A payment taken by another provider must never be sent to the Stripe
    // refund API, and a Paymob order must not be refunded as a card.
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "pending_payment", paymentMethod: "Paymob", items: [] },
    ]);
    await handlePaidOrderCannotComplete(details);
    expect(processRefund).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethod: "Paymob" }),
    );
  });

  it("tells the buyer, with the amount that was owed", async () => {
    db.orders.findMany.mockResolvedValue([
      { id: "o1", total: 120, status: "abandoned", items: [] },
      { id: "o2", total: 80, status: "abandoned", items: [] },
    ]);
    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(db.notifications.create).toHaveBeenCalled();
    expect(db.notifications.create.mock.calls[0][0].data.message).toContain("200");
    expect(mail).toHaveBeenCalled();
    expect(mail.mock.calls[0][2]).toBe("order-out-of-stock-refund");
    expect(mail.mock.calls[0][3].amount).toBe("200.00");
  });

  it("keeps a failed refund on record as pending", async () => {
    processRefund.mockRejectedValue(new Error("stripe down"));

    await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

    expect(db.orders.updateMany.mock.calls[0][0].data.refundStatus).toBe("pending");
  });

  it("still defaults to pending_payment for the normal path", async () => {
    await handlePaidOrderCannotComplete(details);

    // Each order is claimed on its own status, so the first claim is for the
    // order that was pending_payment.
    expect(db.orders.updateMany.mock.calls[0][0].where.status).toBe("pending_payment");
  });
});

it("gives the reserved stock back when the payment could not be filled", async () => {
  await handlePaidOrderCannotComplete({ ...details, statuses: ["pending_payment"] });

  expect(db.products.updateMany).toHaveBeenCalledWith({
    where: { id: "p1", reservedStock: { gte: 2 } },
    data: { stock: { increment: 2 }, reservedStock: { decrement: 2 } },
  });
  expect(db.products.updateMany).toHaveBeenCalledWith({
    where: { id: "p2", reservedStock: { gte: 1 } },
    data: { stock: { increment: 1 }, reservedStock: { decrement: 1 } },
  });
});

it("does not release an abandoned order the cron already released", async () => {
  db.orders.findMany.mockResolvedValue([
    { id: "o1", total: 120, status: "abandoned", items: [{ productId: "p1", quantity: 2 }] },
  ]);
  await handlePaidOrderCannotComplete({ ...details, statuses: ["abandoned"] });

  expect(db.products.updateMany).not.toHaveBeenCalled();
});

it("does not release an order another run already claimed", async () => {
  // The lifecycle cron closed and released o1 in between; the claim finds it
  // gone, so this run must not release its stock a second time.
  db.orders.findMany.mockResolvedValue([
    { id: "o1", total: 120, status: "pending_payment", items: [{ productId: "p1", quantity: 2 }] },
  ]);
  db.orders.updateMany.mockResolvedValue({ count: 0 });

  await handlePaidOrderCannotComplete({ ...details, statuses: ["pending_payment"] });

  expect(db.products.updateMany).not.toHaveBeenCalled();
});

// completeOrders is the path a stamped order has to go through (rows 206/215).
//
// The admin clear action does not remove the stamp and hope something else
// finishes the order: completeOrders has two callers, the COD placement and the
// Stripe webhook, and for a stamped card order the webhook answered a day ago.
// So the action calls completeOrders itself, and the stamp is cleared in the same
// claim that takes the stock.
//
// These drive the real completeOrders with a mocked prisma, so what is pinned is
// the claim it actually writes - the where, the data, and the stock it takes -
// not a mock's agreement.
jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent: jest.fn() };
  };
}, { virtual: true });

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    orders: { updateMany: jest.fn(), findMany: jest.fn() },
    products: { updateMany: jest.fn(), findMany: jest.fn() },
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    cart_items: { findMany: jest.fn().mockResolvedValue([]), delete: jest.fn(), update: jest.fn() },
    discount_codes: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
    coupon_redemptions: { count: jest.fn(), create: jest.fn() },
    coupon_claims: { deleteMany: jest.fn() },
    productAnalytics: { upsert: jest.fn().mockResolvedValue({}) },
    userAnalytics: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(), update: jest.fn() },
    shops: { findMany: jest.fn().mockResolvedValue([]) },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn().mockResolvedValue(null) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
const mockLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockLogger,
}));

import prisma from "@packages/libs/prisma";
import { completeOrders } from "../../apps/order-service/src/controllers/order/shared";

const db = prisma as any;
const buyer = { id: "buyer-1", name: "Buyer", email: "b@example.com" };

const stamped = {
  id: "order-1",
  shopId: "shop-1",
  sessionId: "session-1",
  userId: "buyer-1",
  status: "abandoned",
  total: 300,
  discountAmount: 0,
  couponCode: null,
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  items: [{ productId: "p1", quantity: 3, price: 100, selectedOptions: {} }],
  needsReconciliationAt: new Date("2026-12-06T08:00:00.000Z"),
  reconciliationReason: "Payment captured for an order whose stock is no longer held.",
};

beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((work: any) => work(db));
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.stock_reservations.findFirst.mockResolvedValue(null);
  db.stock_reservations.findMany.mockResolvedValue([]);
});

describe("completing an order that carries a reconciliation stamp", () => {
  it("claims it and clears the stamp in the same write, and takes the units", async () => {
    const completed = await completeOrders(
      [stamped],
      buyer,
      {
        status: "Paid",
        paymentIntentId: "pi_1",
        paymentMethod: "Credit Card",
        needsReconciliationAt: null,
        reconciliationClearedAt: new Date("2026-12-06T09:00:00.000Z"),
        reconciliationClearedBy: "admin-1",
        reconciliationClearedReason: "Seller restocked the units",
      },
      "Credit Card",
      ["abandoned", "pending_payment"],
      { claimStampedOrder: true, stockOnly: true },
    );

    // The claim: both statuses this action may complete from, and no stamp arm,
    // because this is the caller that clears it.
    expect(db.orders.updateMany).toHaveBeenNthCalledWith(1, {
      where: { id: "order-1", status: { in: ["abandoned", "pending_payment"] } },
      data: expect.objectContaining({
        status: "Paid",
        needsReconciliationAt: null,
        reconciliationClearedBy: "admin-1",
      }),
    });
    // No held row for the session, so the units come from available stock - which
    // is what the admin action checked before it got here.
    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: { id: "p1", stock: { gte: 3 } },
      data: { stock: { decrement: 3 }, totalSales: { increment: 3 } },
    });
    expect(completed.map((order: any) => order.id)).toEqual(["order-1"]);
  });

  // The admin action's response says the units came from what is available now,
  // so that caller does not get the reservedStock fallback: it refuses instead.
  it("refuses instead of spending another buyer's hold when the caller asked for stock only", async () => {
    db.products.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      completeOrders(
        [stamped],
        buyer,
        { status: "Paid", needsReconciliationAt: null },
        "Credit Card",
        ["abandoned", "pending_payment"],
        { claimStampedOrder: true, stockOnly: true },
      ),
    ).rejects.toThrow(/Not enough stock for product p1/);

    // One attempt, on available stock, and never the reservedStock arm.
    expect(db.products.updateMany).toHaveBeenCalledTimes(1);
    expect(db.products.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "p1", stock: { gte: 3 } },
      }),
    );
  });

  // The webhook and COD callers keep the fallback: they are completing a payment
  // that has already happened, so a competing hold must not stop them.
  it("still falls back to reservedStock for a caller that did not ask for stock only", async () => {
    db.products.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    const completed = await completeOrders(
      [stamped],
      buyer,
      { status: "Paid" },
      "Credit Card",
      ["abandoned", "pending_payment"],
      { claimStampedOrder: true },
    );

    expect(db.products.updateMany).toHaveBeenNthCalledWith(2, {
      where: { id: "p1", reservedStock: { gte: 3 } },
      data: { reservedStock: { decrement: 3 }, totalSales: { increment: 3 } },
    });
    expect(completed.map((order: any) => order.id)).toEqual(["order-1"]);
  });

  // Every other caller still carries the guard: the COD placement claims
  // pending_payment by default, and a stamped order is pending_payment.
  it("still refuses a stamped order for a caller that did not ask for it", async () => {
    await completeOrders([stamped], buyer, { status: "Pending", paymentMethod: "Cash on Delivery" }, "Cash on Delivery");

    expect(db.orders.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "order-1",
        status: { in: ["pending_payment"] },
        AND: [{ OR: [{ needsReconciliationAt: null }, { needsReconciliationAt: { isSet: false } }] }],
      },
      data: expect.objectContaining({ status: "Pending" }),
    });
  });
});

describe("the notification marker the job sends by", () => {
  const claim = {
    status: "Paid",
    paymentIntentId: "pi_1",
    paymentMethod: "Credit Card",
  };

  it("names the orders a confirmation could not schedule when the marker misses", async () => {
    // The stamp is the only thing the notification job looks for, so a marker
    // write that matches nothing leaves the buyer's confirmation and the sellers'
    // alerts owed with nothing scheduled - and the orders are confirmed anyway.
    // The assertion that carries the behaviour: the loss is on the record, naming
    // the orders this request confirmed, instead of the run reporting success.
    db.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.notifyPendingAt ? { count: 0 } : { count: 1 },
    );

    await completeOrders([stamped, { ...stamped, id: "order-2" }], buyer, claim as any);

    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining("2 of the 2 orders confirmed in this request were not stamped"),
    );
    expect(String(mockLogger.error.mock.calls[0][0])).toContain("order-1, order-2");
  });

  it("says nothing about scheduling when the marker lands", async () => {
    await completeOrders([stamped], buyer, claim as any);

    // Named, not a blanket "no error was logged": this path already logs about a
    // missing admin account, and a control that forbids every line would be
    // asserting something else.
    const said = mockLogger.error.mock.calls.map((call: any[]) => String(call[0])).join(" | ");
    expect(said).not.toContain("were not stamped");
  });
});

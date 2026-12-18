// The three route guards that refuse a malformed order id before anything is read.
//
// Each of them answers `next(new NotFoundError(...))` - a 404, not a 400: a malformed id names no
// order, which is the same answer as an order that does not exist, and it is what #1841's getCase
// check (a 400) is not. None of the three was pinned: no spec passed a non-hex id to any of these
// routes, so deleting any guard left every suite green.
//
// The second half of each case is the one that matters. Asserting only "eventually refused" passes
// with the guard moved BELOW the read, which is a different bug: the handler would query the
// database for an id that cannot exist, and a store that answers something for it would then be
// believed. So each case also asserts the two reads never ran.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), warning: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    // The log's read is the second one the guard has to keep the handler away from.
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null), create: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    shops: { findUnique: jest.fn() },
    notifications: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}));

import prisma from "@packages/libs/prisma";
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import { cancelOrder, getOrderDetails, updateDeliveryStatus } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const MALFORMED = "nope";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

let next: jest.Mock;
beforeEach(() => {
  jest.clearAllMocks();
  next = jest.fn();
  // The routes have gates before the read that are not the guard under test - a seller's shop, a
  // body field - and a case that let one of those refuse would pass with the guard deleted. These
  // answers take each route to the point where it would read, so the read assertions below can
  // fail when a guard is gone.
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findFirst.mockResolvedValue(null);
  db.orders.findUnique.mockResolvedValue(null);
});

// One row per route: the request shape the guard sits behind, so a case cannot pass by being
// refused earlier for a different reason (a missing body field, a missing seller).
const ROUTES: { name: string; call: (res: any) => Promise<any> }[] = [
  {
    name: "getOrderDetails",
    call: (res) =>
      getOrderDetails(
        { params: { id: MALFORMED }, role: "buyer", user: { id: "buyer-1" }, seller: undefined } as any,
        res,
        next,
      ),
  },
  {
    name: "updateDeliveryStatus",
    call: (res) =>
      updateDeliveryStatus(
        { params: { orderId: MALFORMED }, body: { deliveryStatus: "Delivered" }, seller: { id: "seller-1" } } as any,
        res,
        next,
      ),
  },
  {
    name: "cancelOrder",
    call: (res) =>
      cancelOrder(
        { params: { orderId: MALFORMED }, body: { reason: "the buyer asked us to stop it" }, user: { id: "buyer-1" } } as any,
        res,
        next,
      ),
  },
];

describe("a malformed order id is a 404 before anything is read", () => {
  it.each(ROUTES)("$name refuses it without touching the database", async ({ call }) => {
    const res = makeRes();

    await call(res);

    // A not-found, not a 500 and not a 400: the id names no order, which is the same answer as an
    // order that is not there.
    expect(next).toHaveBeenCalledTimes(1);
    const error: any = next.mock.calls[0][0];
    expect(error).toBeInstanceOf(Error);
    expect(error.statusCode).toBe(404);
    // The message, not only the status: the paths behind these guards answer 404 for their own
    // reasons ("Shop not found", "Order not found"), so a status-only assertion passes when the
    // guard is gone and something further down refuses instead. This pattern is the guard's own
    // words in all three routes, and no not-found message behind them matches it.
    expect(error.message).toMatch(/Invalid order ID format/);
    // And before the read: a guard below the query would still refuse, and would still have asked
    // the database about an id that cannot exist.
    expect(db.orders.findUnique).not.toHaveBeenCalled();
    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(db.order_events.aggregateRaw).not.toHaveBeenCalled();
    // The handler answered through next, not through the response: no partial body was sent.
    expect(res.json).not.toHaveBeenCalled();
  });
});

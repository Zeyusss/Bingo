// The reconciliation queue sends the order's number, so the screen can name a row the way the
// buyer's page does.
//
// Two halves, because they fail separately, the way the admin detail's shop name does: the
// SELECT (what the query asks the database for) and the RESPONSE (what the route hands back).
// A select with no column leaves the screen holding only an id, and the screen then falls back
// to six characters of it - which is the state this cut exists to end. The response half is
// here because a row that is selected and then dropped on the way out is the same defect one
// step later, and the route answers the rows themselves rather than a hand-built shape.
//
// The narrowing this guards against is real: the queue's select is deliberately narrow (a
// comment above it says so), so a later hand trimming it back would take this column with it
// and every screen assertion would still pass on its fixture.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    order_events: { findMany: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://u:p@localhost:5432/db";

import prisma from "@packages/libs/prisma";
import { getReconciliationQueue } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const stampedRow = {
  id: "ord_01HZX9ABCDEFGH",
  orderNumber: "ORD-1042",
  status: "paid",
  total: 487,
  paymentMethod: "card",
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: null,
  refundOwedMinor: null,
  needsReconciliationAt: new Date("2026-12-19T20:00:00.000Z").toISOString(),
  reconciliationReason: "payment_after_release",
  reconciliationKind: null,
  createdAt: new Date("2026-12-18T20:00:00.000Z").toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
};

const answer = async () => {
  db.orders.findMany.mockResolvedValue([stampedRow]);
  db.orders.count.mockResolvedValue(1);
  const res: any = {
    statusCode: null,
    body: null,
    status(code: number) { this.statusCode = code; return this; },
    json(body: any) { this.body = body; return this; },
  };
  await getReconciliationQueue({ query: {} }, res, (error: any) => { throw error; });
  return res;
};

afterEach(() => jest.clearAllMocks());

it("asks the database for the number, so a narrower select cannot take it away", async () => {
  await answer();
  const select = db.orders.findMany.mock.calls[0][0].select;
  expect(select.orderNumber).toBe(true);
});

it("hands the number to the screen, because a selected column the route drops names nothing", async () => {
  const res = await answer();
  expect(res.statusCode).toBe(200);
  expect(res.body.orders[0].orderNumber).toBe("ORD-1042");
});

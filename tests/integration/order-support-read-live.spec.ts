// The buyer's order-support summary, read through real Prisma against a scratch replica set.
//
// The unit specs answer this read with doubles that return what the test told them to, which
// cannot show that a field the buyer needs is actually selected, or that the seller's and the
// admin's copies of the same order do not carry it. That is the shape of mistake this file
// exists for: a buyer-only fact that leaks sideways, or a state the buyer's card prints that
// the query never fetched.
//
// Two orders, because the sentence needs the day the buyer reported:
// - one with a request carrying the report date and a case awaiting the shop;
// - one whose case is open with no request row at all, where the day falls back to the day
//   the case was opened.
import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { assertTestDatabase } = require("../support/test-database");
const id = () => randomBytes(12).toString("hex");
const buyerId = id(), sellerId = id(), shopId = id();
const askedOrderId = id(), openedOnlyOrderId = id();
const askedRequestId = id(), askedCaseId = id(), openedOnlyCaseId = id();
const orderIds = [askedOrderId, openedOnlyOrderId];
const reportedAt = new Date("2026-12-08T10:00:00Z");
const openedOnlyAt = new Date("2026-12-09T15:30:00Z");
let db: PrismaClient;
let handlers: typeof import("../../apps/order-service/src/controllers/order/orders");

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL;
  assertTestDatabase(url, "order support test");
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/bingo_(integration_)?test\?/.test(url ?? "")) {
    throw new Error("Run with the local replica set from test:integration:mongo or the CI scratch database.");
  }
  process.env.DATABASE_URL = url;
  db = require("@packages/libs/prisma").default;
  handlers = require("../../apps/order-service/src/controllers/order/orders");

  await db.users.create({ data: { id: buyerId, name: "Scratch buyer", email: `${buyerId}@example.test`, password: "unused" } });
  await db.sellers.create({ data: {
    id: sellerId, name: "Scratch seller", email: `${sellerId}@example.test`, country: "EG",
    password: "unused", phone_number: `scratch-${sellerId}`,
  } });
  await db.shops.create({ data: { id: shopId, name: "Scratch shop", slug: shopId, address: "Scratch", sellerId, category: [] } });

  const common = {
    userId: buyerId, shopId, status: "Paid", deliveryStatus: "Delivered",
    paymentMethod: "Credit Card", total: 250, deliveredAt: new Date("2026-12-06T09:00:00Z"),
  };
  await db.orders.createMany({ data: orderIds.map((orderId) => ({ id: orderId, ...common })) });

  await db.help_requests.create({ data: {
    id: askedRequestId, orderId: askedOrderId, userId: buyerId, shopId,
    type: "damaged", message: "The mug arrived cracked.", createdAt: reportedAt,
    sellerNotifiedAt: reportedAt, caseOpenedAt: reportedAt,
  } });
  await db.order_cases.createMany({ data: [
    { id: askedCaseId, orderId: askedOrderId, userId: buyerId, shopId, helpRequestId: askedRequestId,
      status: "awaiting_seller", type: "damaged", openedAt: reportedAt },
    // No request row for this one: the buyer's day has to come from the case itself.
    { id: openedOnlyCaseId, orderId: openedOnlyOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "open", type: "other", openedAt: openedOnlyAt },
  ] });
});

afterAll(async () => {
  if (!db) return;
  await db.order_cases.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.help_requests.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.orders.deleteMany({ where: { id: { in: orderIds } } });
  await db.shops.deleteMany({ where: { id: shopId } });
  await db.sellers.deleteMany({ where: { id: sellerId } });
  await db.users.deleteMany({ where: { id: buyerId } });
  await db.$disconnect();
});

const response = () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
};

const detailAs = async (req: Record<string, unknown>) => {
  const res = response();
  const next = jest.fn();
  await handlers.getOrderDetails(req as any, res as any, next);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  return res.json.mock.calls[0][0].order;
};

it("carries the case state and the day the buyer reported it, from the request", async () => {
  const order = await detailAs({ role: "user", user: { id: buyerId }, params: { id: askedOrderId } });
  expect(order.orderSupport).toMatchObject({
    action: "view_case",
    caseState: "awaiting_seller",
    reportedAt: reportedAt.toISOString(),
    // One surface answers what happens next, so the case arm carries no window dates.
    closesAt: null,
    refundLimitAt: null,
  });
});

it("falls back to the day the case was opened when no request is on the order", async () => {
  const order = await detailAs({ role: "user", user: { id: buyerId }, params: { id: openedOnlyOrderId } });
  expect(order.orderSupport).toMatchObject({
    action: "view_case",
    caseState: "open",
    reportedAt: openedOnlyAt.toISOString(),
  });
});

it("keeps both fields out of the seller's and the admin's copy of the same order", async () => {
  for (const req of [
    { role: "seller", seller: { id: sellerId }, user: { id: sellerId, role: "seller" }, params: { id: askedOrderId } },
    { role: "admin", user: { id: id(), role: "admin" }, params: { id: askedOrderId } },
  ]) {
    const order = await detailAs(req);
    expect(order).not.toHaveProperty("orderSupport");
    expect(JSON.stringify(order)).not.toContain("awaiting_seller");
    expect(JSON.stringify(order)).not.toContain(reportedAt.toISOString());
  }
});

// The buyer's order-support summary, read through real Prisma against a scratch replica set.
//
// The unit specs answer this read with doubles that return what the test told them to, which
// cannot show that a field the buyer needs is actually selected, or that the seller's and the
// admin's copies of the same order do not carry it. That is the shape of mistake this file
// exists for: a buyer-only fact that leaks sideways, or a state the buyer's card prints that
// the query never fetched.
//
// Three orders, because the sentence needs the day the buyer reported, and because the case
// row's own order id is stored two ways in this collection:
// - one with a request carrying the report date and a case awaiting the shop;
// - one whose case is open with no request row at all, where the day falls back to the day
//   the case was opened;
// - one whose only case row was inserted with a plain string orderId, the form six live rows
//   carry. Prisma's `@db.ObjectId` coerces a typed query to the ObjectId form, so that row
//   used to be invisible here and the buyer was offered "Report a problem" on an order that
//   already had a case open.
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
const askedOrderId = id(), openedOnlyOrderId = id(), stringFormOrderId = id(), unnamedStateOrderId = id();
const askedRequestId = id(), askedCaseId = id(), openedOnlyCaseId = id(), stringFormCaseId = id(), unnamedStateCaseId = id();
const orderIds = [askedOrderId, openedOnlyOrderId, stringFormOrderId, unnamedStateOrderId];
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
  await db.shops.create({ data: { id: shopId, name: "Scratch shop", slug: shopId, address: "Scratch", sellerId, category: [], isDeleted: false } });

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
    // The state nothing in the tree writes, on two live rows. The buyer payload used to
    // filter its read on a list of four statuses, so a row like this was invisible and the
    // order answered `report`. A unit double cannot show that the filter is gone - it
    // answers whatever the test told it to whatever the pipeline says - so the proof lives
    // here, against a real read.
    { id: unnamedStateCaseId, orderId: unnamedStateOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "awaiting_admin", type: "other", openedAt: openedOnlyAt },
  ] });

  // The third order's case, written the way the six live rows are: a raw insert, with the
  // order's id as a plain string. `createMany` cannot produce this row - the schema's
  // `@db.ObjectId` coerces the string to an ObjectId - so the fixture goes around it, which
  // is exactly how the live rows came to exist.
  await db.$runCommandRaw({
    insert: "order_cases",
    documents: [{
      _id: { $oid: stringFormCaseId },
      orderId: stringFormOrderId,
      userId: { $oid: buyerId },
      shopId: { $oid: shopId },
      helpRequestId: { $oid: id() },
      status: "open",
      type: "other",
      openedAt: { $date: openedOnlyAt.toISOString() },
      updatedAt: { $date: openedOnlyAt.toISOString() },
    }],
  });
});

afterAll(async () => {
  if (!db) return;
  await db.order_cases.deleteMany({ where: { orderId: { in: orderIds } } });
  // The string-form row is invisible to that delete for the same reason it was invisible to
  // the read, so it is removed the way it was written.
  await db.$runCommandRaw({
    delete: "order_cases",
    deletes: [{ q: { orderId: stringFormOrderId }, limit: 0 }],
  });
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

it("reads a case whose order id was stored as a plain string, so the page cannot offer to report it", async () => {
  const order = await detailAs({ role: "user", user: { id: buyerId }, params: { id: stringFormOrderId } });
  // The point of the case: without the tolerant read this order answers `report`, which is
  // the one action a buyer with a case already open must not be offered.
  expect(order.orderSupport.action).not.toBe("report");
  expect(order.orderSupport).toMatchObject({ action: "view_case", caseState: "open", reportedAt: openedOnlyAt.toISOString() });
});

it("shows a case in a state the model does not name, instead of offering to report it again", async () => {
  const order = await detailAs({ role: "user", user: { id: buyerId }, params: { id: unnamedStateOrderId } });
  // The two live orders this came from answered `report` over a case that existed.
  expect(order.orderSupport.action).toBe("view_case");
  // The state is the catch-all, not the raw status: the page prints a sentence per state
  // and a build that cannot name this one must not print a guess about where the case is.
  expect(order.orderSupport.caseState).toBe("in_review");
  expect(order.orderSupport.reportedAt).toBe(openedOnlyAt.toISOString());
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

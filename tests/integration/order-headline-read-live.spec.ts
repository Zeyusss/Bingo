import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { projectOrderState } from "@packages/utils/order-state";
import { refundLineFor } from "@packages/utils/refund-copy";

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { assertTestDatabase } = require("../support/test-database");
const id = () => randomBytes(12).toString("hex");
const buyerId = id(), sellerId = id(), shopId = id();
const currentId = id(), replayId = id();
const casePrefix = randomBytes(11).toString("hex");
const orderIds = [currentId, replayId];
const at = new Date("2026-12-01T10:00:00Z");
const events = ["order_placed", "payment_settled", "shipped"].map((kind, i) => ({
  seq: i + 1, at, kind, actorType: "system",
}));
let db: PrismaClient;
let handlers: typeof import("../../apps/order-service/src/controllers/order/orders");

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL;
  assertTestDatabase(url, "order headline test");
  // Only the runner's scratch databases (local script or CI) are valid here.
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
  const common = { userId: buyerId, shopId, status: "Paid", deliveryStatus: "Packed", paymentMethod: "Credit Card", total: 250 };
  const projection = events.reduce<ReturnType<typeof projectOrderState> | null>(
    (prior, event) => projectOrderState(prior, event, event.seq), null,
  );
  await db.orders.create({ data: {
    id: currentId, ...common, refundStatus: "refunded", refundSettledMinor: 25000,
    stateVersion: 3, stateProjection: projection!,
  } });
  await db.orders.create({ data: { id: replayId, ...common, stateVersion: 3 } });
  await db.order_events.createMany({ data: orderIds.flatMap((orderId) => events.map((event) => ({
    orderId, ...event, idempotencyKey: `${orderId}:${event.seq}`,
  }))) });
  await db.ledger_entries.create({ data: {
    orderId: currentId, account: "platform", entryType: "cod_settlement", amountMinor: 25000,
    direction: "debit", idempotencyKey: `${currentId}:settled`, reference: "keep-private",
  } });
  await db.order_cases.createMany({ data: [
    { id: `${casePrefix}01`, decisionOutcome: "no_refund" },
    { id: `${casePrefix}02`, decisionOutcome: "full_refund" },
  ].map(({ id: caseId, decisionOutcome }) => ({
    id: caseId, orderId: currentId, userId: buyerId, shopId, helpRequestId: id(),
    status: "decided", type: "other", openedAt: at, decidedAt: at, decisionOutcome,
  })) });
});

afterAll(async () => {
  if (!db) return;
  await db.order_cases.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.order_events.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.ledger_entries.deleteMany({ where: { orderId: { in: orderIds } } });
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

it("returns the same headline from the current snapshot or batch replay through real Prisma", async () => {
  const res = response();
  const next = jest.fn();
  await handlers.getSellerOrders({ seller: { id: sellerId }, query: {} }, res as any, next);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  const list = res.json.mock.calls[0][0].orders;
  expect(list).toHaveLength(2);
  for (const orderId of orderIds) {
    const buyer = response();
    await handlers.getOrderDetails({ role: "user", user: { id: buyerId }, params: { id: orderId } }, buyer as any, next);
    if (next.mock.calls.length) throw next.mock.calls[0][0];
    const detail = buyer.json.mock.calls[0][0].order;
    const sellerRow = list.find((row: { id: string }) => row.id === orderId);
    expect(sellerRow.orderHeadline).toEqual(detail.orderHeadline);
    expect(sellerRow.orderHeadline).toEqual(orderId === currentId
      ? { label: "Refund issued", sentence: refundLineFor("refunded", "cash"), buyerUpdate: true }
      : { label: "Shipped", sentence: "It has left the shop.", buyerUpdate: false });
    expect(sellerRow).not.toHaveProperty("stateProjection");
    expect(sellerRow).not.toHaveProperty("refundSettledMinor");
    expect(JSON.stringify(sellerRow)).not.toContain("keep-private");
  }
});

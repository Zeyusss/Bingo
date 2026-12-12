// A decided case that kept the money, proven against a scratch replica set through the real
// cancel route.
//
// The finding this file pins: the cancel route's only case guard read `fundsFrozenAt` and
// `openCaseId`, and the decision itself clears those. So an order whose case was decided with
// no refund, or with a replacement owed, could still be cancelled - the buyer refunded what an
// operator refused, or refunded and given a replacement. The guard is now the decision, stamped
// on the order inside the transaction that decides the case, and this is that stamp refusing a
// real cancel.
import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

// A real in-memory Redis, not a jest.fn(): the decision path takes a lease before it decides
// (claimLease), and a mock that answers nothing makes every decision look like one already in
// progress. Only the commands this path uses are here, and they behave like the originals:
// SET NX answers nil when the key is held, and the scripts compare the token.
jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string, ...rest: unknown[]) => {
        if (rest.includes("NX") && store.has(key)) return null;
        store.set(key, value);
        return "OK";
      },
      eval: async (script: string, _count: number, key: string, token: string) => {
        if (store.get(key) !== token) return 0;
        if (String(script).includes("del")) store.delete(key);
        return 1;
      },
      del: async (key: string) => (store.delete(key) ? 1 : 0),
    },
  };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { assertTestDatabase } = require("../support/test-database");
const id = () => randomBytes(12).toString("hex");
const buyerId = id(), sellerId = id(), shopId = id();
const keptOrderId = id(), replacementOrderId = id(), plainOrderId = id();
const orderIds = [keptOrderId, replacementOrderId, plainOrderId];
const decidedAt = new Date("2026-12-10T12:00:00Z");
let db: PrismaClient;
let handlers: typeof import("../../apps/order-service/src/controllers/order/orders");
let caseHandlers: typeof import("../../apps/order-service/src/controllers/order/cases");
let decideCase: typeof import("../../apps/order-service/src/utils/case-decision").decideCase;

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL;
  assertTestDatabase(url, "cancel refused by decision test");
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/bingo_(integration_)?test\?/.test(url ?? "")) {
    throw new Error("Run with the local replica set from test:integration:mongo or the CI scratch database.");
  }
  process.env.DATABASE_URL = url;
  db = require("@packages/libs/prisma").default;
  handlers = require("../../apps/order-service/src/controllers/order/orders");
  caseHandlers = require("../../apps/order-service/src/controllers/order/cases");
  decideCase = require("../../apps/order-service/src/utils/case-decision").decideCase;

  await db.users.create({ data: { id: buyerId, name: "Scratch buyer", email: `${buyerId}@example.test`, password: "unused" } });
  await db.sellers.create({ data: {
    id: sellerId, name: "Scratch seller", email: `${sellerId}@example.test`, country: "EG",
    password: "unused", phone_number: `scratch-${sellerId}`,
  } });
  await db.shops.create({ data: { id: shopId, name: "Scratch shop", slug: shopId, address: "Scratch", sellerId, category: [] } });

  const paid = { userId: buyerId, shopId, status: "Paid", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250 };
  await db.orders.createMany({ data: [
    // The two states the finding is about: decided, money kept, order still in a step a
    // cancel is allowed from, and no refund status for the route's own guard to refuse.
    { id: keptOrderId, ...paid, caseDecisionBlocksCancelAt: decidedAt, caseDecisionBlocksCancelOutcome: "no_refund" },
    { id: replacementOrderId, ...paid, caseDecisionBlocksCancelAt: decidedAt, caseDecisionBlocksCancelOutcome: "replacement" },
    // The control: the same shape with no decision behind it. Cash on delivery, so the
    // cancel path records a hand refund instead of calling a payment provider.
    { id: plainOrderId, ...paid, status: "Pending", paymentMethod: "Cash on Delivery" },
  ] });
});

afterAll(async () => {
  if (!db) return;
  await db.orders.deleteMany({ where: { id: { in: [...orderIds, ...writeOrderIds] } } });
  await db.shops.deleteMany({ where: { id: shopId } });
  await db.sellers.deleteMany({ where: { id: sellerId } });
  await db.users.deleteMany({ where: { id: buyerId } });
  await db.$disconnect();
});

const cancel = async (orderId: string) => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handlers.cancelOrder({ user: { id: buyerId }, params: { orderId } } as any, res as any, next);
  return { res, next };
};

const refused = async (orderId: string) => {
  const { res, next } = await cancel(orderId);
  const body = res.json.mock.calls[0]?.[0] ?? next.mock.calls[0]?.[0]?.message;
  return { status: res.status.mock.calls[0]?.[0] ?? next.mock.calls[0]?.[0]?.statusCode, message: body?.message ?? body };
};

it("refuses a cancel on a case decided with no refund, and names that decision", async () => {
  const { status, message } = await refused(keptOrderId);
  expect(status).toBe(409);
  expect(message).toBe(
    "The case on this order was decided against a refund, so the order cannot be cancelled. You can read the decision on your case.",
  );
  const row = await db.orders.findUnique({ where: { id: keptOrderId }, select: { status: true, refundStatus: true } });
  // Nothing moved: the order is still Paid with no refund on it, which is the whole point.
  expect(row).toEqual({ status: "Paid", refundStatus: null });
});

it("refuses a cancel on a case decided with a replacement, and names that decision", async () => {
  const { status, message } = await refused(replacementOrderId);
  expect(status).toBe(409);
  expect(message).toBe(
    "The case on this order was decided in favour of a replacement, so the order cannot be cancelled. You can read the decision on your case.",
  );
  const row = await db.orders.findUnique({ where: { id: replacementOrderId }, select: { status: true, refundStatus: true } });
  expect(row).toEqual({ status: "Paid", refundStatus: null });
});

it("still cancels an order with no decision behind it", async () => {
  const { res, next } = await cancel(plainOrderId);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  expect(res.status).toHaveBeenCalledWith(200);
  const row = await db.orders.findUnique({ where: { id: plainOrderId }, select: { status: true } });
  expect(row?.status).toBe("Cancelled");
});

// The write side. The three cases above preseed the stamp, which proves the read refuses; these
// prove the two writers keep the invariant the guard depends on: a decision cannot exist
// without the stamp, and a reopen cannot leave one behind.
const writeOrderId = id(), writeCaseId = id();
const writeOrderIds = [writeOrderId];

beforeAll(async () => {
  await db.orders.create({ data: {
    id: writeOrderId, userId: buyerId, shopId, status: "Paid", deliveryStatus: "Ordered",
    paymentMethod: "Credit Card", total: 250,
  } });
  // The seller's earning: a reopen re-holds it, so the reopen refuses to run without one.
  await db.ledger_entries.create({ data: {
    orderId: writeOrderId, shopId, account: "seller", entryType: "sale_earning",
    amountMinor: 25000, direction: "credit", idempotencyKey: `${writeOrderId}:earning`,
    availableAt: new Date("2026-12-09T10:00:00Z"),
  } });
  await db.order_cases.create({ data: {
    id: writeCaseId, orderId: writeOrderId, userId: buyerId, shopId, helpRequestId: id(),
    status: "open", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
  } });
});

afterAll(async () => {
  if (!db) return;
  await db.ledger_entries.deleteMany({ where: { orderId: { in: writeOrderIds } } });
  await db.order_cases.deleteMany({ where: { orderId: { in: writeOrderIds } } });
  await db.orders.deleteMany({ where: { id: { in: writeOrderIds } } });
});

it("stamps the order when the real decision path keeps the money", async () => {
  const outcome = await decideCase({
    caseId: writeCaseId, actorId: id(), outcome: "no_refund", now: new Date("2026-12-10T12:00:00Z"),
  });
  if (!outcome.ok) throw new Error(`decision refused: ${JSON.stringify(outcome)}`);
  const order = await db.orders.findUnique({
    where: { id: writeOrderId },
    select: { caseDecisionBlocksCancelAt: true, caseDecisionBlocksCancelOutcome: true, refundStatus: true },
  });
  expect(order?.caseDecisionBlocksCancelOutcome).toBe("no_refund");
  expect(order?.caseDecisionBlocksCancelAt).not.toBeNull();
  expect(order?.refundStatus ?? null).toBeNull();
  // And the buyer's cancel refuses on it, through the route, with the sentence for that outcome.
  const { status, message } = await refused(writeOrderId);
  expect(status).toBe(409);
  expect(message).toContain("decided against a refund");
});

it("clears the stamp when the real reopen path reopens the case", async () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await caseHandlers.reopenCase(
    { user: { id: id(), role: "admin" }, params: { id: writeCaseId }, body: { note: "new facts" } } as any,
    res as any,
    next,
  );
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  if (res.status.mock.calls[0]?.[0] !== 200) {
    throw new Error(`reopen refused: ${JSON.stringify(res.json.mock.calls[0]?.[0])}`);
  }
  const order = await db.orders.findUnique({
    where: { id: writeOrderId },
    select: { caseDecisionBlocksCancelAt: true, caseDecisionBlocksCancelOutcome: true },
  });
  expect(order?.caseDecisionBlocksCancelAt ?? null).toBeNull();
  expect(order?.caseDecisionBlocksCancelOutcome ?? null).toBeNull();
  const row = await db.order_cases.findUnique({ where: { id: writeCaseId }, select: { status: true, decidedAt: true } });
  // A reopened case is undecided; whether it lands back on "open" or straight to the seller's
  // queue is the reopen's own business, and this spec is about the stamp.
  expect(row?.decidedAt ?? null).toBeNull();
  expect(["open", "awaiting_seller"]).toContain(row?.status);
});

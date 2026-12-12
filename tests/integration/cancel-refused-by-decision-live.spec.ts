// A decided case that still stands against the money moving, proven against a scratch replica
// set through the real routes and the real claim.
//
// The finding this file pins: the cancel route's only case guard read `fundsFrozenAt` and
// `openCaseId`, and the decision itself clears those. So an order whose case was decided
// against a refund, or in favour of a replacement, could still be cancelled - and so could a
// lost-chargeback row, whose order carries no refund status at all. The question is now
// recomputed from the case rows inside the claim, and a case stops standing only when a payout
// of ours is proven against that decision's own key in the ledger.
import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

// A real in-memory Redis, not a jest.fn(): the decision path takes a lease before it decides,
// and a mock that answers nothing makes every decision look like one already in progress.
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
const refusedOrderId = id(), replacementOrderId = id(), plainOrderId = id();
const lossOrderId = id(), paidLossOrderId = id(), claimOrderId = id();
const orderIds = [refusedOrderId, replacementOrderId, plainOrderId, lossOrderId, paidLossOrderId, claimOrderId];
const caseIds = [id(), id(), id(), id(), id()];
let db: PrismaClient;
let handlers: typeof import("../../apps/order-service/src/controllers/order/orders");
let claim: typeof import("../../apps/order-service/src/utils/order-cancel").cancelOrderClaim;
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
  claim = require("../../apps/order-service/src/utils/order-cancel").cancelOrderClaim;
  decideCase = require("../../apps/order-service/src/utils/case-decision").decideCase;

  await db.users.create({ data: { id: buyerId, name: "Scratch buyer", email: `${buyerId}@example.test`, password: "unused" } });
  await db.sellers.create({ data: {
    id: sellerId, name: "Scratch seller", email: `${sellerId}@example.test`, country: "EG",
    password: "unused", phone_number: `scratch-${sellerId}`,
  } });
  await db.shops.create({ data: { id: shopId, name: "Scratch shop", slug: shopId, address: "Scratch", sellerId, category: [] } });

  const paid = { userId: buyerId, shopId, status: "Paid", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250 };
  await db.orders.createMany({ data: [
    { id: refusedOrderId, ...paid },
    { id: replacementOrderId, ...paid },
    { id: plainOrderId, ...paid, status: "Pending", paymentMethod: "Cash on Delivery" },
    // A lost-chargeback row: the case settled without a payout of ours, and the order carries
    // no refund status, so the cancel route's own refund guard is silent on it.
    { id: lossOrderId, ...paid },
    { id: paidLossOrderId, ...paid },
    { id: claimOrderId, ...paid },
  ] });
  await db.order_cases.createMany({ data: [
    { id: caseIds[0], orderId: refusedOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "decided", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
      decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "no_refund" },
    { id: caseIds[1], orderId: replacementOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "decided", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
      decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "replacement" },
    { id: caseIds[2], orderId: lossOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "closed", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
      decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "no_refund",
      refundStatus: "manual_settled",
      refundReference: "not paid by hand: the bank returned this payment to the buyer through a chargeback" },
    { id: caseIds[3], orderId: paidLossOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "closed", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
      decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "no_refund",
      refundStatus: "manual_settled" },
    { id: caseIds[4], orderId: claimOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "decided", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
      decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "no_refund" },
  ] });
  // The payout of ours, at the decision's own key: proof that this decision's money moved.
  await db.ledger_entries.create({ data: {
    orderId: paidLossOrderId, shopId, account: "platform", entryType: "refund", amountMinor: 25000,
    direction: "debit", idempotencyKey: `case-refund-${caseIds[3]}`,
  } });
});

afterAll(async () => {
  if (!db) return;
  await db.ledger_entries.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.order_cases.deleteMany({ where: { orderId: { in: orderIds } } });
  await db.orders.deleteMany({ where: { id: { in: orderIds } } });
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
  const body = res.json.mock.calls[0]?.[0] ?? next.mock.calls[0]?.[0]?.message;
  return {
    status: res.status.mock.calls[0]?.[0] ?? next.mock.calls[0]?.[0]?.statusCode,
    message: body?.message ?? body,
    res,
    next,
  };
};
const refused = (orderId: string) => cancel(orderId);

it("refuses a cancel on a case decided against a refund, and names that decision", async () => {
  const { status, message } = await refused(refusedOrderId);
  expect(status).toBe(409);
  expect(message).toBe("The case on this order was decided against a refund, so the order cannot be cancelled. You can read the decision on your case.");
  const row = await db.orders.findUnique({ where: { id: refusedOrderId }, select: { status: true, refundStatus: true } });
  expect(row).toEqual({ status: "Paid", refundStatus: null });
});

it("refuses a cancel on a case decided in favour of a replacement", async () => {
  const { status, message } = await refused(replacementOrderId);
  expect(status).toBe(409);
  expect(message).toBe("The case on this order was decided in favour of a replacement, so the order cannot be cancelled. You can read the decision on your case.");
});

it("refuses a lost-chargeback row whose order carries no refund status and no payout", async () => {
  // The hole the refund-status guard cannot cover: the loss writes no refund status on the
  // order, so this refusal can only come from the case rows and the ledger.
  const { status, message } = await refused(lossOrderId);
  expect(status).toBe(409);
  // Named by the outcome the case row carries. What makes this arm different is where the
  // refusal comes from: the order has no refund status, so nothing but the case row and the
  // missing payout could have refused it.
  expect(message).toBe(
    "The case on this order was decided against a refund, so the order cannot be cancelled. You can read the decision on your case.",
  );
});

it("allows the cancel once that decision's own payout is recorded", async () => {
  // Proof of our own movement under this decision's key: the case no longer stands against
  // the money moving, so the guard steps aside and the cancel proceeds.
  const { res, next } = await cancel(paidLossOrderId);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  expect(res.status).toHaveBeenCalledWith(200);
  const row = await db.orders.findUnique({ where: { id: paidLossOrderId }, select: { status: true } });
  expect(row?.status).toBe("Cancelled");
});

it("still cancels an order with no decision behind it", async () => {
  const { res, next } = await cancel(plainOrderId);
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  expect(res.status).toHaveBeenCalledWith(200);
});

it("refuses in the claim itself, not only in the route that read the order", async () => {
  // The claim is where a cancel is actually decided, and a decision can land between the
  // route's read and this write. Driven directly, so removing the claim's own read reds this.
  const outcome = await db.$transaction((tx: any) =>
    claim(tx, { id: claimOrderId, userId: buyerId, status: "Paid", deliveryStatus: "Ordered", refundStatus: null },
      [], { asAdmin: false, operatorReason: null, operatorId: null }),
  );
  expect(outcome).toBe(false);
});

it("stamps nothing: the decision is read from the case row the real decision path writes", async () => {
  const freshOrderId = id(), freshCaseId = id();
  await db.orders.create({ data: { id: freshOrderId, userId: buyerId, shopId, status: "Paid", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250 } });
  await db.order_cases.create({ data: { id: freshCaseId, orderId: freshOrderId, userId: buyerId, shopId, helpRequestId: id(),
    status: "open", type: "other", openedAt: new Date("2026-12-09T10:00:00Z") } });
  await db.ledger_entries.create({ data: { orderId: freshOrderId, shopId, account: "seller", entryType: "sale_earning",
    amountMinor: 25000, direction: "credit", idempotencyKey: `${freshOrderId}:earning` } });
  const outcome = await decideCase({ caseId: freshCaseId, actorId: id(), outcome: "no_refund", now: new Date("2026-12-10T12:00:00Z") });
  if (!outcome.ok) throw new Error(`decision refused: ${JSON.stringify(outcome)}`);
  const { status, message } = await refused(freshOrderId);
  expect(status).toBe(409);
  expect(message).toContain("decided against a refund");
  await db.ledger_entries.deleteMany({ where: { orderId: freshOrderId } });
  await db.order_cases.deleteMany({ where: { orderId: freshOrderId } });
  await db.orders.deleteMany({ where: { id: freshOrderId } });
});

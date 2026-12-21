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
  await db.shops.create({ data: { id: shopId, name: "Scratch shop", slug: shopId, address: "Scratch", sellerId, category: [], isDeleted: false } });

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
      decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "full_refund",
      refundStatus: "manual_settled" },
    { id: caseIds[4], orderId: claimOrderId, userId: buyerId, shopId, helpRequestId: id(),
      status: "decided", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
      decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "no_refund" },
  ] });
  // The payout of ours, at the decision's own key: proof that this decision's money moved.
  await db.ledger_entries.create({ data: {
    orderId: paidLossOrderId, caseId: caseIds[3], shopId, account: "platform", entryType: "refund",
    amountMinor: 25000, direction: "debit", idempotencyKey: `case-refund-${caseIds[3]}`,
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

it("allows the cancel only where the decision itself refunded, and its payout is recorded", async () => {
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
  // The row is the one the database returns, not a hand-built literal: a literal is how a
  // required field (refundSettledMinor) went missing from this call and turned the whole spec
  // gate red while the claim itself was fine.
  const claimRow = await db.orders.findUnique({ where: { id: claimOrderId } });
  expect(claimRow).toBeTruthy();
  const outcome = await db.$transaction((tx: any) =>
    claim(tx, claimRow!, [], { asAdmin: false, operatorId: null, unitsAlreadyReturned: true }),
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

// Every term of the ledger filter, one negative case each, because a proof that only ever sees a
// row matching every term cannot tell which term is doing the work. Each row below matches the
// others and breaks exactly one.
const seed = async (options: {
  outcome?: string;
  reopenedAt?: Date | null;
  refundKey?: string | null;
  ledger?: Record<string, unknown> | null;
  ledgerOrderId?: string;
  ledgerCaseId?: string;
}) => {
  const orderId = id(), caseId = id();
  await db.orders.create({ data: {
    id: orderId, userId: buyerId, shopId, status: "Paid", deliveryStatus: "Ordered",
    paymentMethod: "Credit Card", total: 250,
  } });
  await db.order_cases.create({ data: {
    id: caseId, orderId, userId: buyerId, shopId, helpRequestId: id(), status: "decided", type: "other",
    openedAt: new Date("2026-12-09T10:00:00Z"), decidedAt: new Date("2026-12-10T12:00:00Z"),
    decisionOutcome: options.outcome ?? "full_refund", reopenedAt: options.reopenedAt ?? null,
    refundKey: options.refundKey ?? null,
  } });
  const key = options.refundKey || (options.reopenedAt
    ? `case-refund-${caseId}-${options.reopenedAt.getTime()}`
    : `case-refund-${caseId}`);
  if (options.ledger) {
    await db.ledger_entries.create({ data: {
      orderId: options.ledgerOrderId ?? orderId, caseId: options.ledgerCaseId ?? caseId, shopId, account: "platform",
      entryType: "refund", amountMinor: 25000, direction: "debit",
      idempotencyKey: key, ...options.ledger,
    } as any });
  }
  return { orderId, caseId, key };
};

const cleanup = async (orderId: string, caseId: string) => {
  await db.ledger_entries.deleteMany({ where: { OR: [{ orderId }, { caseId }] } });
  await db.order_cases.deleteMany({ where: { orderId } });
  await db.orders.deleteMany({ where: { id: orderId } });
};

it.each([
  ["the wrong account", { account: "seller" }],
  ["a credit instead of a debit", { direction: "credit" }],
  ["an entry type that is not a refund", { entryType: "sale_earning" }],
  ["a zero amount", { amountMinor: 0 }],
] as const)("does not treat a movement with %s as a payout", async (_name, override) => {
  const { orderId, caseId } = await seed({ ledger: override });
  const { status } = await cancel(orderId);
  expect(status).toBe(409);
  await cleanup(orderId, caseId);
});

it("still refuses a decision that kept the money when a payout is recorded at its key", async () => {
  // The one state where the protected-outcome arm and the payout arm disagree: a real debit at
  // this decision's own key. A debit proves something was recorded, never that a full refund is
  // permitted now, so the cancel must still refuse. Deleting the PROTECTED_OUTCOMES arm turns
  // this case green, which is the whole reason it is here.
  const { orderId, caseId } = await seed({ outcome: "no_refund", ledger: {} });
  expect((await cancel(orderId)).status).toBe(409);
  await cleanup(orderId, caseId);
});

it("does not treat the right key on a different case as this case's payout", async () => {
  // Right order, right key, right entry type, right direction - and another case's id. Without
  // the caseId binding in the ledger read this row proves a payout for a decision it does not
  // belong to.
  const otherCaseId = id();
  const { orderId, caseId } = await seed({ ledger: {}, ledgerCaseId: otherCaseId });
  expect((await cancel(orderId)).status).toBe(409);
  await cleanup(orderId, caseId);
});

it("does not treat the right key on a different order as this order's payout", async () => {
  const otherOrderId = id();
  const { orderId, caseId, key } = await seed({ ledger: {}, ledgerOrderId: otherOrderId });
  const { status } = await cancel(orderId);
  expect(status).toBe(409);
  await cleanup(orderId, caseId);
  await db.ledger_entries.deleteMany({ where: { idempotencyKey: key } });
  await db.orders.deleteMany({ where: { id: otherOrderId } });
});

it("counts a hand payout that settled at the -settled key", async () => {
  const orderId = id(), caseId = id();
  await db.orders.create({ data: { id: orderId, userId: buyerId, shopId, status: "Paid", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250 } });
  await db.order_cases.create({ data: { id: caseId, orderId, userId: buyerId, shopId, helpRequestId: id(),
    status: "decided", type: "other", openedAt: new Date("2026-12-09T10:00:00Z"),
    decidedAt: new Date("2026-12-10T12:00:00Z"), decisionOutcome: "full_refund" } });
  await db.ledger_entries.create({ data: { orderId, caseId, shopId, account: "platform",
    entryType: "cod_settlement", amountMinor: 25000, direction: "debit",
    idempotencyKey: `case-refund-${caseId}-settled` } });
  const { status } = await cancel(orderId);
  expect(status).toBe(200);
  await cleanup(orderId, caseId);
});

it("tells one reopen round's payout from the other's", async () => {
  const reopenedAt = new Date("2026-12-11T09:00:00Z");
  // The round-2 key proves the current decision.
  const current = await seed({ reopenedAt, ledger: {} });
  const first = await cancel(current.orderId);
  if (first.status !== 200) throw new Error(`reopen round 2 refused: ${first.status} ${String(first.message)}`);
  await cleanup(current.orderId, current.caseId);
  // A payout under round 1's key proves nothing about round 2, so the case still stands.
  const stale = await seed({ reopenedAt });
  await db.ledger_entries.deleteMany({ where: { caseId: stale.caseId } });
  await db.ledger_entries.create({ data: { orderId: stale.orderId, caseId: stale.caseId, shopId,
    account: "platform", entryType: "refund", amountMinor: 25000, direction: "debit",
    idempotencyKey: `case-refund-${stale.caseId}` } });
  expect((await cancel(stale.orderId)).status).toBe(409);
  await cleanup(stale.orderId, stale.caseId);
});

it("refuses on an order carrying two cases, one decided and one still holding the mark", async () => {
  // The shape the earlier guard could not see: a decided case and an open one on the same order.
  // The open case owns the order's money mark, so the open-case guard answers for it; the decided
  // one is what this cut adds, and the claim has to refuse on that rather than on the mark.
  const orderId = id(), decidedCaseId = id(), openCaseId = id();
  await db.orders.create({ data: {
    id: orderId, userId: buyerId, shopId, status: "Paid", deliveryStatus: "Ordered",
    paymentMethod: "Credit Card", total: 250, fundsFrozenAt: new Date("2026-12-09T10:00:00Z"),
    openCaseId,
  } });
  await db.order_cases.createMany({ data: [
    { id: decidedCaseId, orderId, userId: buyerId, shopId, helpRequestId: id(), status: "decided",
      type: "other", openedAt: new Date("2026-12-08T10:00:00Z"), decidedAt: new Date("2026-12-09T09:00:00Z"),
      decisionOutcome: "replacement" },
    { id: openCaseId, orderId, userId: buyerId, shopId, helpRequestId: id(), status: "open",
      type: "other", openedAt: new Date("2026-12-09T10:00:00Z") },
  ] });
  const { status } = await cancel(orderId);
  expect(status).toBe(409);
  await db.order_cases.deleteMany({ where: { orderId } });
  await db.orders.deleteMany({ where: { id: orderId } });
});

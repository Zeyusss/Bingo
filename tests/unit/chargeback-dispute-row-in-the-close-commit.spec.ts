// The lost-chargeback close writes two things: the loss on the order and the dispute record that
// says the bank decided it. They used to be written in different places - the dispute row on the
// module client before the transaction opened - so a close that failed after it left a row saying
// "lost" over an order that still reads as unresolved, and every later read of the dispute record
// prices that order as money the bank kept.
//
// Row 2301. The case below is the failed commit: the transaction throws, and the dispute row must
// not be on the store afterwards. It is red against the close that wrote the row outside the
// transaction, and the green case beside it pins that the row still gets written when the commit
// succeeds - a fix that dropped the write would pass the first case and fail that one.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "5f2b8c1e9a7d4b0012ab34cd": 3 }),
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    chargeback_disputes: { findFirst: jest.fn(), upsert: jest.fn() },
    order_events: {
      findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
    order_cases: { aggregateRaw: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    $transaction: jest.fn(),
  },
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

const disputeStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  disputeStateAtProvider: (...a: any[]) => disputeStateAtProvider(...a),
  refundStateAtProvider: jest.fn(async () => "none"),
  refundReadingAtProvider: jest.fn(async () => ({ state: "none" })),
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { caseRowsAggregateRaw } from "./helpers/order-case-rows-double";

const ORDER_ID = "5f2b8c1e9a7d4b0012ab34cd";
const DISPUTE_ID = "dp_1";

const stampedOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  isDeleted: false,
  shopId: "shop-1",
  userId: "buyer-1",
  status: "Paid",
  total: 300,
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  needsReconciliationAt: new Date("2026-11-02T10:00:00Z"),
  reconciliationKind: "dispute",
  reconciliationReason: DISPUTE_RECONCILIATION_REASON,
  chargebackDisputeId: DISPUTE_ID,
  refundStatus: null,
  refundOwedMinor: null,
  ...over,
});

// The record has not caught up with the provider: it says the dispute is open, and the provider
// says the bank kept the money. That is the one arm that writes the dispute row.
const runClose = async ({ commit }: { commit: boolean }) => {
  const raw = require("../helpers/raw-command").rawCommandDouble({ [ORDER_ID]: 3 });
  const txDisputes = { upsert: jest.fn(async (args: any) => args?.create ?? {}) };
  const txOrders: any = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    findUnique: jest.fn(async () => ({ stateVersion: raw.versions.get(ORDER_ID) ?? 3 })),
  };
  (prisma.orders.findUnique as jest.Mock).mockResolvedValue(stampedOrder());
  (prisma.chargeback_disputes.findFirst as jest.Mock).mockResolvedValue({ state: "open" });
  (prisma.chargeback_disputes.upsert as jest.Mock).mockClear();
  disputeStateAtProvider.mockResolvedValue("lost");
  (prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
    if (!commit) throw new Error("the commit failed");
    return fn(
      asTransactionHandle({
        orders: txOrders,
        chargeback_disputes: txDisputes,
        audit_logs: { create: jest.fn().mockResolvedValue({}) },
        order_cases: { aggregateRaw: caseRowsAggregateRaw([]), count: jest.fn().mockResolvedValue(0) },
        $runCommandRaw: raw,
        order_events: {
          findMany: jest.fn(async () => [{ seq: 1, kind: "order_placed", actorType: "buyer", at: new Date(0), data: null }]),
          findUnique: jest.fn(async () => null),
          create: jest.fn(async (args: any) => args?.data ?? {}),
        },
      }),
    );
  });

  const req: any = {
    user: { id: "admin-1", role: "admin" },
    params: { orderId: ORDER_ID },
    body: { reason: "The bank decided the dispute for the cardholder after review.", amountMinor: 30000 },
    requestId: "req-1",
  };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await closeLostChargeback(req, res, next).catch(() => undefined);
  return { txDisputes, res, next };
};

describe("the dispute row the lost-chargeback close writes", () => {
  it("is not written when the commit fails", async () => {
    // The whole row: a dispute recorded as lost over an order whose loss was never written is a
    // record that a later sync prices, and the person who tried to close it was told it failed.
    const { txDisputes } = await runClose({ commit: false });
    expect(prisma.chargeback_disputes.upsert).not.toHaveBeenCalled();
    expect(txDisputes.upsert).not.toHaveBeenCalled();
  });

  it("is written in the commit that writes the loss", async () => {
    const { txDisputes } = await runClose({ commit: true });
    expect(txDisputes.upsert).toHaveBeenCalledTimes(1);
    expect(txDisputes.upsert.mock.calls[0][0]).toMatchObject({
      where: { orderId_disputeId: { orderId: ORDER_ID, disputeId: DISPUTE_ID } },
      create: expect.objectContaining({ state: "lost", disputeId: DISPUTE_ID }),
      update: expect.objectContaining({ state: "lost" }),
    });
    // And never on the module client, which is what put it outside the transaction.
    expect(prisma.chargeback_disputes.upsert).not.toHaveBeenCalled();
  });
});

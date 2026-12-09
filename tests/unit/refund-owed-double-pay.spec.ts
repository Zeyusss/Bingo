// The hand-settle route records a payout, so the amount it records has to be what is
// still owed rather than what the row once said was owed.
//
// Two fallbacks in the tree answer "what is still owed" with the whole order total when
// the row carries no recorded debt: settle-pending-refund.ts:139-140 and the admin
// hand-settle at orders.ts:4634-4635, which is the one that writes money. Both were
// written when `refundedMinor` was the only figure available, and their reasoning is
// right about it: every commit writes the whole total into `refundedMinor` as a
// reservation, so subtracting it read zero on exactly the rows that owe everything.
//
// What that reasoning is silent about is money that already moved. `refundSettledMinor`
// counts that, and the route does not select it. So on a row whose refundedMinor is the
// 300 reservation, whose settled marker is 200, and whose recorded debt is 0 - the shape
// orders.ts:1742 writes, because it computes the debt as total minus the reservation -
// the route records a 300 payout on top of the 200 that already went back.
//
// These cases drive the route itself. The first two red at the amount the route writes
// today; the third is the control that must not move.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
    ledger_entries: { create: jest.fn() },
    notifications: { create: jest.fn() },
    order_cases: { findMany: jest.fn() },
  };
  client.$transaction = jest.fn(async (fn: any) => fn(client));
  return { __esModule: true, default: client };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  releaseDelayDaysForShop: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
  refundStateAtProvider: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { settleManualOrderRefund } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

/** A 300.00 order whose refund the queue is holding, with 200.00 already gone back. */
const queuedRow = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  refundStatus: "manual",
  // The reservation: every commit writes the whole total here, which is why the route's
  // own fallback reasoning cannot use it as "what went back".
  refundedMinor: 30000,
  // What actually moved. The route does not select this today.
  refundSettledMinor: 20000,
  // What the queue recorded as owed. orders.ts:1742 writes 0 here on this shape,
  // because it computes total minus the reservation.
  refundOwedMinor: 0,
  total: 300,
  refundAttempts: 1,
  userId: "u1",
  // Cash: no payment intent, so the route does not ask the provider before settling.
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  needsReconciliationAt: null,
  reconciliationReason: null,
  reconciliationKind: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  ...over,
});

const call = async (row: Record<string, unknown>) => {
  db.orders.findUnique.mockResolvedValue(row);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.ledger_entries.create.mockResolvedValue({});
  db.notifications.create.mockResolvedValue({});
  const req: any = { params: { orderId: row.id }, body: {}, user: { id: "admin-1" } };
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload: any) => {
    res.body = payload;
    return res;
  });
  await settleManualOrderRefund(req, res, jest.fn());
  return res;
};

/** The amount the route recorded as paid out by hand, in minor units. */
const recordedPayoutMinor = () => {
  const first = db.ledger_entries.create.mock.calls[0];
  if (!first) return null;
  return first[0].data.amountMinor;
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe("the hand-settle route records what is still owed, not what was once owed", () => {
  it("records the remainder after the part that already went back", async () => {
    const res = await call(queuedRow());
    expect(res.statusCode).toBe(200);
    // 300 total, 200 already settled: 100 is what a person still has to send.
    expect(recordedPayoutMinor()).toBe(10000);
  });

  it("records the remainder on a row that carries a recorded debt too", async () => {
    // The same row as a case would leave it: a debt recorded before the part settled.
    const res = await call(queuedRow({ refundOwedMinor: 30000 }));
    expect(res.statusCode).toBe(200);
    expect(recordedPayoutMinor()).toBe(10000);
  });

  it("still records the whole total when nothing has settled", async () => {
    // The control: no settled marker, no recorded debt, so the whole order is owed.
    // This is the case the existing fallback exists for and it must not move.
    const res = await call(
      queuedRow({ refundSettledMinor: null, refundOwedMinor: null }),
    );
    expect(res.statusCode).toBe(200);
    expect(recordedPayoutMinor()).toBe(30000);
  });

  it("tells the buyer the amount that was actually handed over", async () => {
    await call(queuedRow());
    const notice = db.notifications.create.mock.calls[0];
    expect(notice).toBeDefined();
    expect(notice[0].data.message).toContain("100.00");
  });
});

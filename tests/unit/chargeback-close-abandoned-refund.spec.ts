// The lost-chargeback close, on a row whose queued refund owed nothing.
//
// The close asks the provider whether a pending refund is still live, and when
// it answers "none" it cancels the queued refund and says so in the receipt.
// The amount it says it cancelled is `refundStillOwedMinor`: the cap the queue
// recorded, less what has already gone back. Reading the raw column instead
// reported money that had already been refunded as a refund this close
// abandoned, and the receipt then printed it - a person reading "the queued
// refund of 300.00 was cancelled" over a refund that had already settled has no
// way to tell it apart from one that was really stopped.
//
// The zero case is the other half: a refund that owed nothing is not "a queued
// refund of 0.00 was cancelled". No clause at all, and the field that carries
// the same fact carries 0.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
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

// The provider is asked whether the pending refund is still live. Every case
// below answers "none": nothing is in flight and nothing was ever paid.
const refundStateAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundStateAtProvider: (...a: any[]) => refundStateAtProvider(...a),
  refundReadingAtProvider: jest.fn(async (order: any) => ({
    state: await refundStateAtProvider(order),
  })),
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { closeLostChargeback } from "../../apps/order-service/src/controllers/order/reconciliation";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";

const ORDER_ID = "5f2b8c1e9a7d4b0012ab34cd";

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
  // A refund the queue committed and a person has not sent.
  refundStatus: "pending",
  refundOwedMinor: 30000,
  ...over,
});

const closeOnce = async (order: any) => {
  const txOrders = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
  (prisma.orders.findUnique as jest.Mock).mockResolvedValue(order);
  (prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) =>
    // `audit_logs` is here because the close writes its audit row inside this
    // transaction and asks it to throw on failure (row 1247). A transaction client
    // without the collection makes that write throw, so the close 500s on a fixture
    // gap rather than on the behaviour under test.
    fn({ orders: txOrders, audit_logs: { create: jest.fn().mockResolvedValue({}) }, $runCommandRaw: jest.fn() }),
  );
  refundStateAtProvider.mockResolvedValue("none");

  const req: any = {
    user: { id: "admin-1", role: "admin" },
    params: { orderId: ORDER_ID },
    body: {
      reason: "The bank decided the dispute for the cardholder after review.",
      amountMinor: 30000,
    },
    requestId: "req-1",
  };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await closeLostChargeback(req, res, next);
  expect(next).not.toHaveBeenCalled();
  return { body: res.json.mock.calls[0]?.[0], txOrders };
};

describe("the lost chargeback close, on a queued refund", () => {
  it("cancels the amount still owed, not the cap the queue recorded", async () => {
    // 100.00 of the 300.00 cap already went back through the provider.
    const { body } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 10000 }),
    );
    expect(body.refundAbandoned).toEqual({ amountMinor: 20000, status: "pending" });
    expect(body.message).toContain("200.00 EGP was cancelled and will not be sent");
    expect(body.message).not.toContain("300.00 EGP was cancelled");
  });

  it("cancels the whole cap when nothing has gone back", async () => {
    const { body } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: null }),
    );
    expect(body.refundAbandoned).toEqual({ amountMinor: 30000, status: "pending" });
    expect(body.message).toContain("300.00 EGP was cancelled and will not be sent");
  });

  it("prints no owed clause at zero when the money had already gone back", async () => {
    const { body } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 30000 }),
    );
    // The fact survives as a field...
    expect(body.refundAbandoned).toEqual({ amountMinor: 0, status: "pending" });
    // ...and not as a money sentence: "a queued refund of 0.00 was cancelled" is
    // a false sentence about money either way it is read.
    // A zero amount, not the "0.00" inside "300.00".
    expect(body.message).not.toMatch(/(?:^|[^0-9.])0\.00 EGP/);
    expect(body.message).not.toContain("queued refund");
    expect(body.message).not.toContain("was cancelled");
    expect(body.message).toContain("nothing was moved");
  });

  it("clears the queued refund on the order in the same commit", async () => {
    const { txOrders } = await closeOnce(
      stampedOrder({ refundedMinor: 30000, refundSettledMinor: 10000 }),
    );
    const data = txOrders.updateMany.mock.calls[0][0].data;
    expect(data.refundOwedMinor).toBeNull();
    expect(data.refundStatus).toBeNull();
    expect(data.chargebackLostMinor).toBe(30000);
  });
});

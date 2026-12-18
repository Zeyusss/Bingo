// A dispute resolved against the seller gives the buyer's coupon use back. The
// give-back has to follow the rows this call deleted, not the rows it read: a
// redemption row can be removed by another writer between the read and the
// delete, and the allowance it hands back is the number the buyer's next
// checkout reads. Handing back a use for a row this call did not remove leaves
// the buyer's limit looser than the code they actually spent.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => {
  // The version the order's row moves to: the row carries 1, so the write lands on 2, and a second
  // write in the same case lands on the next number. Keyed by the order the command names.
  const orderVersions = new Map<string, number>();
  const versionMove = (command: any) => {
    const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
    const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
    orderVersions.set(String(orderId), next);
    return { value: { stateVersion: next }, ok: 1 };
  };
  const client: any = {
    $runCommandRaw: jest.fn(async (command: any) => versionMove(command)),
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
    order_items: { findMany: jest.fn() },
    products: { updateMany: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn() },
    // The cancel claim asks the order's decided cases and the ledger whether one still stands
    // against the money moving (order-cancel-decision.ts); nothing is decided in these cases.
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    ledger_entries: { findFirst: jest.fn(async () => null) },
    notifications: { create: jest.fn() },
    users: { findFirst: jest.fn() },
  };
  // The cancel path runs its writes in one transaction; the mock runs the
  // callback against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {
    couponCode = "";
    orderId = "";
    reason = "cap";
  },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(),
}));
const mockProcessRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: jest.fn(),
  refundStateAtProvider: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { resolveDeliveryDispute } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const disputed = {
  id: "o1",
  userId: "buyer-1",
  status: "Pending",
  stateVersion: 1,
  paymentMethod: "Cash on Delivery",
  deliveryStatus: "Delivered",
  deliveryDisputedAt: new Date(),
  couponCode: "SAVE10",
  shop: { sellerId: "seller-1" },
};

const run = async (resolution: any) => {
  db.orders.findUnique.mockResolvedValue(disputed);
  const res = makeRes();
  await resolveDeliveryDispute(
    { params: { orderId: "o1" }, body: { resolution }, user: { id: "admin-1" } } as any,
    res,
    jest.fn(),
  );
  return { res };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  db.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  db.orders.update.mockResolvedValue({});
  mockProcessRefund.mockResolvedValue({ refunded: true, message: "ok" });
});

describe("resolveDeliveryDispute gives the coupon use back for the rows it deleted", () => {
  it("hands back one use when one of the two rows it read is gone by the time it deletes", async () => {
    db.coupon_redemptions.findMany.mockResolvedValue([
      { id: "redemption-1", couponId: "coupon-1" },
      { id: "redemption-2", couponId: "coupon-1" },
    ]);
    // This fake models a second writer deleting redemption-2 between this
    // call's read and its delete. The row and both ids are the ones the schema
    // holds; nothing here invents a field. The first delete removes a row and
    // the second finds it already gone, which is exactly the interleaving under
    // test - the race is the subject, so modelling it in the fake is the point.
    db.coupon_redemptions.deleteMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await run("cancel-refund");

    const giveBacks = db.coupon_user_usage.updateMany.mock.calls.filter(
      (c: any) => c[0]?.data?.count?.decrement,
    );
    // One row was deleted, so exactly one use goes back. Two would hand the
    // buyer an allowance for a use the code still holds.
    expect(giveBacks).toHaveLength(1);
    // The counter follows the same count: the code gave back one use.
    expect(db.discount_codes.updateMany).toHaveBeenCalledWith({
      where: { id: "coupon-1", usedCount: { gte: 1 } },
      data: { usedCount: { decrement: 1 } },
    });
  });
});

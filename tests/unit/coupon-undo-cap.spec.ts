// A use that lands between the undo's read and its compare-and-set used to
// leave usedCount one low while two redemption rows were on record. With
// maxUses 2 that let a third buyer past the cap. These tests run the real
// cancelOrder and the real resolveCouponFromDb over a small in-memory coupon
// store, so the numbers asserted are the ones the code actually writes.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));

type Row = { couponId: string; userId: string; orderId: string; createdAt: Date };
const mockState: any = {};

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    orders: { updateMany: jest.fn((args: any) => mockState.ordersUpdateMany(args)) },
    products: { updateMany: jest.fn(async () => ({ count: 1 })) },
    coupon_redemptions: {
      findMany: jest.fn(async (args: any) => mockState.redemptions.findMany(args)),
      deleteMany: jest.fn(async (args: any) => mockState.redemptions.deleteMany(args)),
      create: jest.fn(async (args: any) => mockState.redemptions.create(args)),
    },
    discount_codes: {
      findUnique: jest.fn(async (args: any) => mockState.coupons.findUnique(args)),
      updateMany: jest.fn(async (args: any) => mockState.coupons.updateMany(args)),
    },
  };
  const db: any = {
    $transaction: jest.fn((fn: any) => fn(tx)),
    // A snapshot, like the real client returns: the undo puts back the status
    // that was read, not the status the claim wrote on the same object.
    orders: { findUnique: jest.fn(async () => ({ ...mockState.order })), update: jest.fn(async () => ({})) },
    order_items: { findMany: jest.fn(async () => [{ productId: "p1", quantity: 1 }]) },
    shops: {
      findUnique: jest.fn(async () => ({ sellerId: "seller-1", name: "shop" })),
      findMany: jest.fn(async () => [{ id: "shop-1", sellerId: "seller-1" }]),
    },
    users: { findFirst: jest.fn(async () => ({ id: "admin-1" })) },
    notifications: { create: jest.fn(async () => ({})) },
    discount_codes: { findUnique: tx.discount_codes.findUnique },
    coupon_redemptions: { count: jest.fn(async (args: any) => mockState.redemptions.count(args)) },
  };
  return { __esModule: true, default: db };
});
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});
const processRefund = jest.fn();
const refundAlreadyIssued = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: (...a: any[]) => refundAlreadyIssued(...a),
}));

import prisma from "@packages/libs/prisma";
import { cancelOrder } from "../../apps/order-service/src/controllers/order";
import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";
const otherOrderId = "64b7f0f0f0f0f0f0f0f0f0f1";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

let coupon: any;
let rows: Row[];
let order: any;
let otherUseLanded: boolean;

beforeEach(() => {
  jest.clearAllMocks();
  processRefund.mockRejectedValue(new Error("provider down"));
  refundAlreadyIssued.mockResolvedValue(false);

  // The coupon's only use so far is this order's, and the cancel has not given
  // it back yet: one use counted, one redemption row.
  coupon = {
    id: "code-1",
    discountCode: "SAVE10",
    usedCount: 1,
    maxUses: 2,
    perUserLimit: null,
    sellerId: "seller-1",
    expiresAt: null,
    discountType: "percentage",
    discountValue: 10,
  };
  rows = [{ couponId: "code-1", userId: "user-1", orderId: oid, createdAt: new Date("2026-01-01") }];
  otherUseLanded = false;
  order = {
    id: oid,
    userId: "user-1",
    isDeleted: false,
    total: 100,
    status: "Paid",
    paymentMethod: "Credit Card",
    paymentIntentId: null,
    deliveryStatus: null,
    couponCode: "SAVE10",
  };

  mockState.order = order;
  mockState.ordersUpdateMany = async (args: any) => {
    const wanted = args.where.status;
    if (args.data.status === "Cancelled") {
      // the claim
      if (order.status !== wanted) return { count: 0 };
      order.status = "Cancelled";
      order.refundStatus = "pending";
      return { count: 1 };
    }
    // the undo
    if (order.status !== "Cancelled") return { count: 0 };
    order.status = args.data.status;
    order.refundStatus = null;
    return { count: 1 };
  };
  mockState.coupons = {
    findUnique: async () => coupon,
    updateMany: async (args: any) => {
      const data = args.data;
      if (args.where.discountCode) {
        // the cancel giving the use back
        coupon.usedCount -= data.usedCount.decrement;
        return { count: 1 };
      }
      if (data.usedCount?.increment) {
        // Another buyer's checkout takes a use in exactly the window between
        // the read the undo just did and this write.
        if (!otherUseLanded) {
          otherUseLanded = true;
          coupon.usedCount += 1;
          rows.push({ couponId: "code-1", userId: "user-2", orderId: otherOrderId, createdAt: new Date() });
        }
        // Compare-and-set on the count that was read.
        if (coupon.usedCount === args.where.usedCount) {
          coupon.usedCount += 1;
          return { count: 1 };
        }
        return { count: 0 };
      }
      return { count: 0 };
    },
  };
  mockState.redemptions = {
    findMany: async (args: any) =>
      rows.filter((r) => r.orderId === args.where.orderId && r.userId === args.where.userId),
    deleteMany: async (args: any) => {
      const keep = rows.filter(
        (r) => !(r.orderId === args.where.orderId && r.userId === args.where.userId),
      );
      const removed = rows.length - keep.length;
      rows = keep;
      return { count: removed };
    },
    create: async (args: any) => {
      rows.push({ ...args.data });
      return {};
    },
    count: async (args: any) =>
      rows.filter((r) => r.couponId === args.where.couponId && r.userId === args.where.userId).length,
  };
});

const cancel = async () => {
  const res = makeRes();
  await cancelOrder({ params: { orderId: oid }, user: { id: "user-1" } } as any, res, jest.fn());
  return res;
};

describe("the coupon counter when the undo races a use", () => {
  it("counts the restored use, so the code is full and a third buyer is refused", async () => {
    const res = await cancel();

    // The refund failed, so the order came back with its use.
    expect(res.status).toHaveBeenCalledWith(502);
    expect(order.status).toBe("Paid");
    // Two buyers, two uses, two rows: the counter and the rows agree.
    expect(coupon.usedCount).toBe(2);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.userId).sort()).toEqual(["user-1", "user-2"]);
    // The race was recovered from, so it is not left on the log as a drift.
    expect((globalThis as any).__logger.warning).not.toHaveBeenCalledWith(
      expect.stringContaining("another use landed first"),
    );
  });

  it("refuses a different user once the cap is reached", async () => {
    await cancel();

    // A third buyer, a different user, on a code with maxUses 2.
    await expect(resolveCouponFromDb("SAVE10", [], "user-3")).rejects.toThrow(
      /fully used/i,
    );
  });
});

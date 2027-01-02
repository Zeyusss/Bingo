// Row 1355, the server half. The admin order screen prints a discount line from the
// coupon the order's code string resolves to, and the order stores only that string and
// the amount. So the admin detail has to say two more things the screen cannot work out:
// the code string the order holds (its row may be gone), and when the resolved row was
// made (a code deleted and created again under the same unique string resolves to the
// new row). Admin only; the buyer's and the seller's payloads do not grow.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The buyer's detail now reads the dispute row for the figure the bank took, which its page prints.
    // No dispute on these fixtures, so the double answers "none" and the payload carries null.
    chargeback_disputes: { findFirst: jest.fn(async () => null) },
    order_events: { findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn() },
    address: { findUnique: jest.fn() },
    discount_codes: { findUnique: jest.fn() },
    products: { findMany: jest.fn() },
    users: { findUnique: jest.fn() },
    shops: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    order_cases: { findFirst: jest.fn().mockResolvedValue(null), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import { getOrderDetails } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (role: string) => {
  const res = makeRes();
  const next = jest.fn();
  await getOrderDetails(
    { params: { id: oid }, role, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
    res as any,
    next,
  );
  return { res, next };
};


const live = { public_name: "Ten off", discountType: "percentage", discountValue: 10, createdAt: new Date("2026-11-01T00:00:00Z"), usedCount: 4, maxUses: 9, sellerId: "s-1" };

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findUnique.mockResolvedValue({
    id: oid, userId: "user-1", shopId: "shop-1", status: "Paid", couponCode: "SAVE10",
    shippingAddressId: null, shippingAddressSnapshot: null, items: [], discountAmount: 20,
  });
  db.address.findUnique.mockResolvedValue(null);
  db.products.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.users.findUnique.mockResolvedValue({ name: "Z", email: "z@example.test" });
  db.discount_codes.findUnique.mockResolvedValue({ ...live });
});

describe("the admin order detail's coupon", () => {
  it("carries the order's own code string, and the code row's createdAt", async () => {
    const { res, next } = await run("admin");
    expect(next).not.toHaveBeenCalled();
    const order = res.json.mock.calls[0][0].order;
    expect(order.couponCodeUsed).toBe("SAVE10");
    expect(order.couponCode.createdAt).toEqual(live.createdAt);
    // Still no usage figures or seller id, as before.
    expect(order.couponCode).toEqual({ public_name: "Ten off", discountType: "percentage", discountValue: 10, createdAt: live.createdAt });
  });

  it("still carries the code string when the row is gone, with no coupon", async () => {
    db.discount_codes.findUnique.mockResolvedValue(null);
    const { res } = await run("admin");
    const order = res.json.mock.calls[0][0].order;
    expect(order.couponCode).toBeNull();
    expect(order.couponCodeUsed).toBe("SAVE10");
  });

  it("asks the admin's read for createdAt and nobody else's", async () => {
    await run("admin");
    expect(db.discount_codes.findUnique.mock.calls[0][0].select).toHaveProperty("createdAt", true);
    db.discount_codes.findUnique.mockClear();
    await run("user");
    expect(db.discount_codes.findUnique.mock.calls[0][0].select).not.toHaveProperty("createdAt");
  });

  it("gives the buyer and the seller the code string, and createdAt to nobody but the admin", async () => {
    // Row 1357: the buyer's page now names the code the order stored, so the string travels to the
    // buyer and the seller - it is the one coupon fact that is true of the sale. `createdAt` stays
    // the admin's, because it is what that screen uses to tell a code re-made after the order and
    // no other screen reads it.
    for (const role of ["user", "seller"]) {
      const { res } = await run(role);
      const order = res.json.mock.calls[0][0].order;
      expect(order.couponCodeUsed).toBe("SAVE10");
      expect(order.couponCode).not.toHaveProperty("createdAt");
    }
  });
});

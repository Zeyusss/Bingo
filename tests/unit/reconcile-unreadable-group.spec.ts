// Both reconciles read a grouped count and then write counters from it. A group
// key the code cannot read used to be skipped, and a skipped key reads exactly
// like "this row holds nothing" - so the counters were written from a map that
// was missing rows the job never saw. These cases pin the abort.
import {
  reconcileReservedStock,
} from "../../apps/order-service/src/utils/stock-reconcile";
import {
  reconcileCouponUsage,
} from "../../apps/order-service/src/utils/coupon-usage-reconcile";

const OID = { $oid: "6712ab000000000000000001" };

const quietLogger = () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() });

it("stock: a group key it cannot read stops the run instead of counting it as nothing", async () => {
  const prisma: any = {
    products: {
      findMany: jest.fn().mockResolvedValue([
        { id: "p1", title: "A product", reservedStock: 0 },
      ]),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    stock_reservations: {
      groupBy: jest.fn().mockResolvedValue([
        { productId: OID, _sum: { quantity: 3 } },
      ]),
      aggregate: jest.fn(),
      count: jest.fn(),
    },
  };
  const logger = quietLogger();

  const result = await reconcileReservedStock({ prisma, logger, apply: true });

  expect(result.stopped).toMatch(/cannot read/);
  expect(result.fixed).toBe(0);
  // Nothing was written: the whole point of stopping rather than skipping.
  expect(prisma.products.updateMany).not.toHaveBeenCalled();
  expect(prisma.products.update).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalled();
});

it("coupons: a group key it cannot read stops the run instead of writing zero", async () => {
  const prisma: any = {
    discount_codes: {
      findMany: jest.fn().mockResolvedValue([
        { id: "c1", discountCode: "SAVE10", usedCount: 0 },
      ]),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    coupon_redemptions: {
      groupBy: jest.fn().mockResolvedValue([
        { couponId: OID, _count: { _all: 2 } },
      ]),
      count: jest.fn(),
    },
  };
  const logger = quietLogger();

  const result = await reconcileCouponUsage({ prisma, logger, apply: true });

  expect(result.stopped).toMatch(/cannot read/);
  expect(result.fixed).toBe(0);
  expect(prisma.discount_codes.updateMany).not.toHaveBeenCalled();
  expect(prisma.discount_codes.update).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalled();
});

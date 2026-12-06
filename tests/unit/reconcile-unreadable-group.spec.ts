jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
  },
}));
jest.mock("@packages/libs/cron-lock", () => ({
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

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
import { runReservedStockReconcile } from "../../apps/order-service/src/jobs/order-lifecycle.job";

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

it("stock: a stopped run alerts the admin, like the coupon side does", async () => {
  // One unreadable group key stops every product's counter repair. A log line
  // nobody reads is not enough for that.
  const alert = jest.fn().mockResolvedValue(undefined);
  const logger = quietLogger();
  await runReservedStockReconcile({
    prisma: {},
    logger,
    reconcile: jest.fn().mockResolvedValue({
      checked: 3,
      differing: 0,
      fixed: 0,
      wouldFix: 0,
      unwritable: 0,
      excessProducts: 0,
      excessUnits: 0,
      excessSamples: [],
      lostReservations: 0,
      lostUnits: 0,
      lostReservationsLastDay: 0,
      danglingRows: 0,
      danglingUnits: 0,
      stopped: "1 grouped rows carry a productId this code cannot read",
    }),
    alert,
  } as any);
  expect(alert).toHaveBeenCalledTimes(1);
  // The first sentence names the new cause, so an operator does not go looking
  // at reservedStock first.
  expect(alert.mock.calls[0][0]).toMatch(/key could not be read/);
});

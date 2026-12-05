// The coupon usage reconcile keeps discount_codes.usedCount in step with the
// redemption rows. These tests run it against an in-memory store: it reports
// without writing on a dry run, writes only the coupons that differ, skips a
// row whose coupon is gone, and stops rather than rewriting a collection that
// looks wrong in bulk.
import {
  reconcileCouponUsage,
  MAX_FIXES_PER_RUN,
} from "../../apps/order-service/src/utils/coupon-usage-reconcile";

type Coupon = { id: string; discountCode: string; usedCount?: number | null };

const makePrisma = (coupons: Coupon[], rowsByCoupon: Record<string, number>) => {
  const writes: any[] = [];
  const prisma = {
    $runCommandRaw: jest.fn(async (command: any) => {
      if (command.aggregate) {
        return {
          cursor: {
            firstBatch: Object.entries(rowsByCoupon).map(([id, rows]) => ({ couponId: id, rows })),
          },
        };
      }
      writes.push(command);
      const [update] = command.updates;
      // _id is an ObjectId in the collection, so the filter names it as one.
      const target = coupons.find((coupon) => coupon.id === update.q._id.$oid);
      if (!target) return { n: 0, nModified: 0 };
      // The write is conditional on what the run read.
      const matches = update.q.$or
        ? target.usedCount == null || target.usedCount === 0
        : target.usedCount === update.q.usedCount;
      if (!matches) return { n: 0, nModified: 0 };
      target.usedCount = update.u.$set.usedCount;
      return { n: 1, nModified: 1 };
    }),
    discount_codes: { findMany: jest.fn(async () => coupons) },
  };
  return { prisma, writes };
};

const makeLogger = () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() });

describe("reconcileCouponUsage", () => {
  it("reports a coupon whose counter disagrees with its rows, and writes nothing on a dry run", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 1 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: false });

    expect(result).toMatchObject({ checked: 1, differing: 1, fixed: 0, danglingRows: 0 });
    expect(writes).toHaveLength(0);
    expect(coupons[0].usedCount).toBe(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("stores 1, rows say 2"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("would be fixed"));
  });

  it("sets the counter to the counted rows on --apply, and says what it changed", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 1 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 3 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result).toMatchObject({ checked: 1, differing: 1, fixed: 1 });
    expect(coupons[0].usedCount).toBe(3);
    expect(writes).toHaveLength(1);
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("stored usedCount 1, rows said 3. Set to 3"),
    );
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("1 fixed"));
  });

  it("changes nothing the second time it runs", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 1 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2 });

    await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });
    const second = await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });

    expect(second).toMatchObject({ differing: 0, fixed: 0 });
    expect(writes).toHaveLength(1);
  });

  it("reports a row whose coupon is gone and counts it into nothing", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2, "code-gone": 4 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result).toMatchObject({ checked: 1, differing: 0, fixed: 0, danglingRows: 1 });
    expect(writes).toHaveLength(0);
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("point at coupon code-gone, which no longer exists"),
    );
  });

  it("stops without writing when more coupons differ than a run may rewrite", async () => {
    const coupons: Coupon[] = Array.from({ length: MAX_FIXES_PER_RUN + 1 }, (_, index) => ({
      id: `code-${index}`,
      discountCode: `CODE${index}`,
      usedCount: 0,
    }));
    const rows = Object.fromEntries(coupons.map((coupon) => [coupon.id, 1]));
    const { prisma, writes } = makePrisma(coupons, rows);
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result.stopped).toContain(`${MAX_FIXES_PER_RUN + 1} coupons differ`);
    expect(result.fixed).toBe(0);
    expect(writes).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Nothing was written"));
  });

  it("leaves a coupon alone when the count is not believable", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 500000 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result).toMatchObject({ differing: 0, fixed: 0 });
    expect(writes).toHaveLength(0);
    expect(coupons[0].usedCount).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("not believable"),
    );
  });

  it("names the ObjectId in the filter, so the write can match the row", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 1 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2 });

    await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });

    expect(writes[0].updates[0].q._id).toEqual({ $oid: "code-1" });
  });

  it("takes a raised ceiling for a backlog", async () => {
    const coupons: Coupon[] = Array.from({ length: MAX_FIXES_PER_RUN + 1 }, (_, index) => ({
      id: `code-${index}`,
      discountCode: `CODE${index}`,
      usedCount: 0,
    }));
    const rows = Object.fromEntries(coupons.map((coupon) => [coupon.id, 1]));
    const { prisma } = makePrisma(coupons, rows);

    const result = await reconcileCouponUsage({
      prisma,
      logger: makeLogger(),
      apply: true,
      maxFixes: MAX_FIXES_PER_RUN + 1,
    });

    expect(result.stopped).toBeUndefined();
    expect(result.fixed).toBe(MAX_FIXES_PER_RUN + 1);
  });

  it("sets a counter that was never written", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 });

    const result = await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });

    expect(result.fixed).toBe(1);
    expect(coupons[0].usedCount).toBe(2);
  });
});

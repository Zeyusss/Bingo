// The coupon usage reconcile keeps discount_codes.usedCount in step with the
// redemption rows. These tests run it against an in-memory store shaped the way
// Prisma actually answers: `groupBy` returning `couponId` as a string with
// `_count._all`, and `updateMany` returning `{ count }`. A raw aggregate or a raw
// update would fail here rather than pass on a mock that agrees with it.
import {
  reconcileCouponUsage,
  MAX_FIXES_PER_RUN,
  MAX_PLAUSIBLE_ROWS,
} from "../../apps/order-service/src/utils/coupon-usage-reconcile";

type Coupon = { id: string; discountCode: string; usedCount?: number | null };

const makePrisma = (
  coupons: Coupon[],
  rowsByCoupon: Record<string, number>,
  {
    counterAbsent = false,
    seedFails = [],
  }: { counterAbsent?: boolean | string[]; seedFails?: string[] } = {},
) => {
  const writes: any[] = [];
  const prisma = {
    coupon_redemptions: {
      groupBy: jest.fn(async () =>
        Object.entries(rowsByCoupon).map(([couponId, rows]) => ({
          couponId,
          _count: { _all: rows },
        })),
      ),
    },
    discount_codes: {
      findMany: jest.fn(async () => coupons),
      updateMany: jest.fn(async (args: any) => {
        writes.push(args);
        const target = coupons.find((coupon) => coupon.id === args.where.id);
        if (!target) return { count: 0 };
        // The write is conditional on the value that was read.
        if (target.usedCount !== args.where.usedCount) return { count: 0 };
        target.usedCount = args.data.usedCount;
        return { count: 1 };
      }),
    },
    $runCommandRaw: jest.fn(async (command: any) => {
      if (command?.count === "discount_codes") {
        // Per-coupon when given a list, so a test can put unwritable coupons in
        // front of fixable ones.
        const id = command?.query?._id?.$oid;
        const absent = Array.isArray(counterAbsent)
          ? counterAbsent.includes(id)
          : Boolean(counterAbsent);
        return { n: absent ? 1 : 0 };
      }
      if (command?.update === "discount_codes") {
        const filter = command?.updates?.[0]?.q ?? {};
        const set = command?.updates?.[0]?.u?.$set ?? {};
        const id = filter?._id?.$oid;
        const target = coupons.find((coupon) => coupon.id === id);
        // `usedCount: null` selects a field that was never written, and a filter on
        // a value does not. That is the server's rule, and the seeding write is
        // built on it, so the fake keeps it.
        if (!target || filter.usedCount !== null || target.usedCount != null) {
          return { n: 1, nModified: 0 };
        }
        if (seedFails.includes(id)) return { n: 1, nModified: 0 };
        target.usedCount = Number(set.usedCount);
        return { n: 1, nModified: 1 };
      }
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    }),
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

    expect(result).toMatchObject({
      checked: 1,
      differing: 1,
      fixed: 0,
      wouldFix: 1,
      unwritable: 0,
      danglingRows: 0,
    });
    expect(writes).toHaveLength(0);
    expect(coupons[0].usedCount).toBe(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("stores 1, rows say 2"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("would be fixed"));
  });

  it("counts a row with no counter as one the dry run would seed", async () => {
    // A dry run has to say what an apply run would do, and an apply run seeds this
    // row now rather than naming a script for it. So it is inside wouldFix, the
    // line says which write it would take, and nothing is reported as unwritable
    // before a write has been tried.
    const coupons: Coupon[] = [
      { id: "code-1", discountCode: "SAVE10", usedCount: 1 },
      { id: "code-2", discountCode: "ABSENT", usedCount: null },
    ];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2, "code-2": 1 }, { counterAbsent: true });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: false });

    expect(result).toMatchObject({ differing: 2, wouldFix: 2, fixed: 0, unwritable: 0 });
    expect(writes).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("2 would be fixed"));
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("has no usedCount, rows say 1; would seed it to 1"),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("counts the rows through groupBy, not a raw aggregation", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 });

    const result = await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });

    // The fake throws on any raw aggregate or update, so reaching here at all
    // means the count came from groupBy and the write from updateMany.
    expect(prisma.coupon_redemptions.groupBy).toHaveBeenCalledWith({
      by: ["couponId"],
      _count: { _all: true },
    });
    expect(prisma.$runCommandRaw).not.toHaveBeenCalled();
    expect(result).toMatchObject({ checked: 1, differing: 0 });
  });

  it("sets the counter to the counted rows on --apply, and says what it changed", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 1 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 3 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result).toMatchObject({ checked: 1, differing: 1, fixed: 1 });
    expect(coupons[0].usedCount).toBe(3);
    expect(writes[0]).toEqual({ where: { id: "code-1", usedCount: 1 }, data: { usedCount: 3 } });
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

  it("says a stopped run's seed failures are a lower bound, not the whole backlog", async () => {
    // The absent-counter check stops at the ceiling, so a run that stopped only
    // examined the coupons it looked at: printing the count unqualified would
    // claim it had counted the whole backlog.
    const coupons: Coupon[] = Array.from({ length: MAX_FIXES_PER_RUN + 10 }, (_, index) => ({
      id: `code-${index}`,
      discountCode: `CODE${index}`,
      usedCount: index === 0 ? null : 0,
    }));
    const rows = Object.fromEntries(coupons.map((coupon) => [coupon.id, 1]));
    const { prisma } = makePrisma(coupons, rows, { counterAbsent: ["code-0"], seedFails: ["code-0"] });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result.stopped).toBeDefined();
    expect(result.unwritable).toBe(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("at least 1 could not be seeded"));
  });

  it("reports a row whose coupon is gone and counts it into nothing", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    // Two coupons are gone, carrying 4 and 2 rows: the summary counts the rows
    // (6), because that is what its label says, while the log names each coupon.
    const { prisma, writes } = makePrisma(coupons, {
      "code-1": 2,
      "code-gone": 4,
      "code-gone-too": 2,
    });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result).toMatchObject({ checked: 1, differing: 0, fixed: 0, danglingRows: 6 });
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("4 redemption rows point at coupon code-gone"));
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("2 redemption rows point at coupon code-gone-too"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("6 dangling rows skipped"));
    expect(writes).toHaveLength(0);
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("point at coupon code-gone, which no longer exists"),
    );
  });

  it("rewrites up to the ceiling and says what is left when more coupons differ", async () => {
    const coupons: Coupon[] = Array.from({ length: MAX_FIXES_PER_RUN + 1 }, (_, index) => ({
      id: `code-${index}`,
      discountCode: `CODE${index}`,
      usedCount: 0,
    }));
    const rows = Object.fromEntries(coupons.map((coupon) => [coupon.id, 1]));
    const { prisma, writes } = makePrisma(coupons, rows);
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result.stopped).toContain(`${MAX_FIXES_PER_RUN + 1} coupons differ in total`);
    expect(result.stopped).toContain(`this run rewrites the first ${MAX_FIXES_PER_RUN}`);
    expect(result.fixed).toBe(MAX_FIXES_PER_RUN);
    expect(writes).toHaveLength(MAX_FIXES_PER_RUN);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("the rest wait for the next"));
  });

  it("works a backlog off across runs instead of leaving it forever", async () => {
    // Seven coupons differ and a run may rewrite three: the first run fixes three,
    // the second the next three, the third the last one. Before, every run refused
    // and the drift never moved.
    const coupons: Coupon[] = Array.from({ length: 7 }, (_, index) => ({
      id: `code-${index}`,
      discountCode: `CODE${index}`,
      usedCount: 0,
    }));
    const rows = Object.fromEntries(coupons.map((coupon) => [coupon.id, 1]));
    const { prisma, writes } = makePrisma(coupons, rows);
    const logger = makeLogger();

    const first = await reconcileCouponUsage({ prisma, logger, apply: true, maxFixes: 3 });
    const second = await reconcileCouponUsage({ prisma, logger, apply: true, maxFixes: 3 });
    const third = await reconcileCouponUsage({ prisma, logger, apply: true, maxFixes: 3 });

    expect([first.fixed, second.fixed, third.fixed]).toEqual([3, 3, 1]);
    expect(third.stopped).toBeUndefined();
    expect(writes).toHaveLength(7);
  });

  it("stops the absent-counter check at the ceiling instead of walking the backlog", async () => {
    // The check is a round trip per coupon, so a 500-coupon drift must not cost
    // 500 of them under the cron lock: the run pays for its slice and stops.
    const coupons: Coupon[] = Array.from({ length: 500 }, (_, index) => ({
      id: `code-${index}`,
      discountCode: `CODE${index}`,
      usedCount: 0,
    }));
    const rows = Object.fromEntries(coupons.map((coupon) => [coupon.id, 1]));
    const { prisma } = makePrisma(coupons, rows, { counterAbsent: [] });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true, maxFixes: 5 });

    expect(result.fixed).toBe(5);
    expect(prisma.$runCommandRaw).toHaveBeenCalledTimes(5);
    expect(result.stopped).toContain("500 coupons differ in total");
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

  it("leaves a coupon alone when the count is not believable", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 500000 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result).toMatchObject({ differing: 0, fixed: 0 });
    expect(writes).toHaveLength(0);
    expect(coupons[0].usedCount).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("not believable"));
  });

  it("counts a coupon past the ceiling as implausible, so the run does not read as a clean sweep", async () => {
    // A coupon past MAX_PLAUSIBLE_ROWS is skipped, and it used to be in `checked`
    // and in nothing else: "checked 40, differing 0, fixed 0" read exactly like a
    // sweep that found nothing. The skip stays; the count is its own number.
    const coupons: Coupon[] = [
      { id: "big", discountCode: "BIG", usedCount: 2 },
      { id: "fine", discountCode: "FINE", usedCount: 1 },
    ];
    const { prisma, writes } = makePrisma(coupons, { big: MAX_PLAUSIBLE_ROWS + 1, fine: 1 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result).toMatchObject({ checked: 2, differing: 0, fixed: 0, implausible: 1 });
    expect(writes).toHaveLength(0);
    expect(coupons[0].usedCount).toBe(2);
    // The summary line names it beside the other numbers an operator acts on.
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("1 implausible"));
  });

  it("does not count a coupon exactly at the ceiling as implausible", async () => {
    const coupons: Coupon[] = [{ id: "edge", discountCode: "EDGE", usedCount: 1 }];
    const { prisma } = makePrisma(coupons, { edge: MAX_PLAUSIBLE_ROWS });

    const result = await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });

    expect(result.implausible).toBe(0);
    expect(result).toMatchObject({ differing: 1, fixed: 1 });
  });

  it("keeps a clean sweep's summary free of an implausible clause", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result.implausible).toBe(0);
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("implausible"));
  });

  it("seeds a row that has no counter at all, instead of naming a script", async () => {
    // Prisma reads an absent usedCount as 0, and a filter on 0 cannot match an
    // absent field, so the conditional write cannot touch this row however many
    // runs it gets. The seeding write can, and it is the same shape the completion
    // path uses for a coupon's first use.
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2 }, { counterAbsent: true });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma, logger, apply: true });

    expect(result.fixed).toBe(1);
    expect(result.unwritable).toBe(0);
    // The conditional write is not used on this row: it could not have matched it.
    expect(writes).toHaveLength(0);
    expect(coupons[0].usedCount).toBe(2);
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("had no usedCount, rows said 2. Seeded it to 2"),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("works a counter-less backlog off instead of leaving it forever", async () => {
    // Two coupons with no usedCount come first in findMany's order, then two the
    // job writes as ordinary rows, and a run may rewrite one. Before, the slice
    // took the two absent ones, skipped both as unwritable and fixed nothing, every
    // run, so the backlog never shrank and the coupons behind it never got a turn.
    const coupons: Coupon[] = [
      { id: "absent-1", discountCode: "ABSENT1", usedCount: null },
      { id: "absent-2", discountCode: "ABSENT2", usedCount: null },
      { id: "code-1", discountCode: "CODE1", usedCount: 0 },
      { id: "code-2", discountCode: "CODE2", usedCount: 0 },
    ];
    const rows = { "absent-1": 1, "absent-2": 1, "code-1": 1, "code-2": 1 };
    const { prisma, writes } = makePrisma(coupons, rows, { counterAbsent: ["absent-1", "absent-2"] });
    const logger = makeLogger();

    const first = await reconcileCouponUsage({ prisma, logger, apply: true, maxFixes: 1 });
    const second = await reconcileCouponUsage({ prisma, logger, apply: true, maxFixes: 1 });
    const third = await reconcileCouponUsage({ prisma, logger, apply: true, maxFixes: 1 });

    expect([first.fixed, second.fixed, third.fixed]).toEqual([1, 1, 1]);
    expect(first.unwritable).toBe(0);
    // The two absent rows are seeded, and only the third coupon takes the
    // conditional write, because that is the only one with a counter to match.
    expect(coupons.map((coupon) => coupon.usedCount)).toEqual([1, 1, 1, 0]);
    expect(writes.map((write) => write.where.id)).toEqual(["code-1"]);
    // The figure it reports is the total that differs, which is known without
    // checking each one; the slice is what the run writes.
    expect(first.stopped).toContain("4 coupons differ in total");
    expect(first.stopped).toContain("this run rewrites the first 1 it can");
    expect(third.stopped).toContain("2 coupons differ in total");
  });

  it("sets a counter that is stored as zero", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 0 }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 });

    const result = await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });

    expect(result.fixed).toBe(1);
    expect(coupons[0].usedCount).toBe(2);
  });

  it("seeds a counter the row does not have, from the redemption rows it counted", async () => {
    // The row this job exists for: three redemption rows and no counter at all.
    // Prisma cannot match an absent field, so the conditional write every other
    // row goes through cannot touch this one - which is why the row was named and
    // left, every hour, with a script to run by hand. The seeding write is the one
    // that can: filtered on the absent field, it sets the counter to the rows the
    // same run counted.
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma } = makePrisma(coupons, { "code-1": 3 }, { counterAbsent: true });

    const result = await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });

    expect(result.fixed).toBe(1);
    expect(result.unwritable).toBe(0);
    expect(coupons[0].usedCount).toBe(3);
    // And the run after it has nothing left to do, which is the property that
    // makes this a repair rather than a report.
    const again = await reconcileCouponUsage({ prisma, logger: makeLogger(), apply: true });
    expect(again.differing).toBe(0);
    expect(again.fixed).toBe(0);
  });
});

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
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

type Coupon = { id: string; discountCode: string; usedCount?: number | null };

const makePrisma = (
  coupons: Coupon[],
  rowsByCoupon: Record<string, number>,
  { counterAbsent = false }: { counterAbsent?: boolean | string[] } = {},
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
    // The double answers two different commands with two different shapes: the count
    // aggregation with { n }, and the seed's own document write with { nModified }. The
    // declared return type is the union, so a case can stub either one; narrowing it to
    // { n } is what made every seed case a type error rather than a behaviour.
    $runCommandRaw: jest.fn(async (command: any): Promise<{ n?: number; nModified?: number; cursor?: unknown }> => {
      // The absent read is a `find` with one batch, shared with the stock path: the two copies of
      // this question became one function, and the one that survives asks the collection for the
      // document rather than for a count of it. A row that is there is a row whose field is absent,
      // which is the same answer the count gave.
      if (command?.find === "discount_codes") {
        // Per-coupon when given a list, so a test can put unwritable coupons in
        // front of fixable ones.
        const id = command?.filter?._id?.$oid;
        const absent = Array.isArray(counterAbsent)
          ? counterAbsent.includes(id)
          : Boolean(counterAbsent);
        return { cursor: { firstBatch: absent ? [{ _id: id }] : [] } };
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

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: false });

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

  it("counts a row with no counter in the dry run's figure, and the apply run then matches it", async () => {
    // The dry run's number has to be the number the apply run delivers. It used to
    // exclude the absent-counter row, because that row could not be written at all;
    // it can be written now (seeded), so the figure includes it - and the apply run
    // is asserted here to deliver the same count, which is the property that matters.
    const coupons: Coupon[] = [
      { id: "code-1", discountCode: "SAVE10", usedCount: 1 },
      { id: "code-2", discountCode: "ABSENT", usedCount: null },
    ];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2, "code-2": 1 }, { counterAbsent: true });
    prisma.$runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.find === "discount_codes") return { cursor: { firstBatch: [{ _id: "found" }] } };
      if (command?.update === "discount_codes") return { nModified: 1 };
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    });
    const logger = makeLogger();

    const dry = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: false });

    expect(dry).toMatchObject({ differing: 2, wouldFix: 2, fixed: 0, seeded: 0, unwritable: 0 });
    expect(writes).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("2 would be fixed"));

    const applied = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(applied.fixed).toBe(dry.wouldFix);
  });

  it("counts the rows through groupBy, not a raw aggregation", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 });

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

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

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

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

    await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });
    const second = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(second).toMatchObject({ differing: 0, fixed: 0 });
    expect(writes).toHaveLength(1);
  });

  it("says the count of unseeded rows is a lower bound on a run that stopped", async () => {
    // The absent-counter check stops at the ceiling, so a run that stopped only
    // examined the coupons it looked at: printing the count unqualified would
    // claim it had counted the whole backlog. The count that can still be partial
    // is the one for rows whose seed failed - a row the run could not write.
    const coupons: Coupon[] = Array.from({ length: MAX_FIXES_PER_RUN + 10 }, (_, index) => ({
      id: `code-${index}`,
      discountCode: `CODE${index}`,
      usedCount: index === 0 ? null : 0,
    }));
    const rows = Object.fromEntries(coupons.map((coupon) => [coupon.id, 1]));
    const { prisma } = makePrisma(coupons, rows, { counterAbsent: ["code-0"] });
    prisma.$runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.find === "discount_codes") return { cursor: { firstBatch: [{ _id: "found" }] } };
      // The seed for the absent row loses its filter: the row changed under the run.
      if (command?.update === "discount_codes") return { nModified: 0 };
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true, maxFixes: 1 });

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

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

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

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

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

    const first = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true, maxFixes: 3 });
    const second = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true, maxFixes: 3 });
    const third = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true, maxFixes: 3 });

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

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true, maxFixes: 5 });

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
      prisma: asPrismaClient(prisma),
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

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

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

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({ checked: 2, differing: 0, fixed: 0, implausible: 1 });
    expect(writes).toHaveLength(0);
    expect(coupons[0].usedCount).toBe(2);
    // The summary line names it beside the other numbers an operator acts on.
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("1 implausible"));
  });

  it("does not count a coupon exactly at the ceiling as implausible", async () => {
    const coupons: Coupon[] = [{ id: "edge", discountCode: "EDGE", usedCount: 1 }];
    const { prisma } = makePrisma(coupons, { edge: MAX_PLAUSIBLE_ROWS });

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(result.implausible).toBe(0);
    expect(result).toMatchObject({ differing: 1, fixed: 1 });
  });

  it("keeps a clean sweep's summary free of an implausible clause", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 2 }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result.implausible).toBe(0);
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("implausible"));
  });

  it("repairs a row with no counter instead of naming a script at an operator", async () => {
    // Prisma reads an absent usedCount as 0, and a filter on 0 cannot match an
    // absent field, so the conditional write can never reach this row - the raw
    // seed can, and does. The remedy this used to print every hour is gone from
    // the log, because the job now applies it.
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma, writes } = makePrisma(coupons, { "code-1": 2 }, { counterAbsent: true });
    prisma.$runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.find === "discount_codes") return { cursor: { firstBatch: [{ _id: "found" }] } };
      if (command?.update === "discount_codes") return { nModified: 1 };
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({ fixed: 1, seeded: 1, unwritable: 0 });
    // The compare-and-set is never used for this row: it could only miss.
    expect(writes).toHaveLength(0);
    const everyLine = [...logger.info.mock.calls, ...logger.warning.mock.calls, ...logger.error.mock.calls]
      .map((call) => String(call[0]))
      .join("\n");
    expect(everyLine).not.toContain("scripts/backfill-legacy-defaults.mjs");
  });

  it("spends the ceiling on rows with no counter too, and the backlog shrinks", async () => {
    // Two coupons with no usedCount come first in findMany's order, then two the
    // conditional write can reach, and a run may rewrite one. Before, the slice took
    // the two absent-counter ones and fixed nothing, every run, forever: the backlog
    // never shrank. A seed is a write, so those rows now take their turn at the
    // ceiling and then stop differing.
    const coupons: Coupon[] = [
      { id: "absent-1", discountCode: "ABSENT1", usedCount: null },
      { id: "absent-2", discountCode: "ABSENT2", usedCount: null },
      { id: "code-1", discountCode: "CODE1", usedCount: 0 },
      { id: "code-2", discountCode: "CODE2", usedCount: 0 },
    ];
    const rows = { "absent-1": 1, "absent-2": 1, "code-1": 1, "code-2": 1 };
    const { prisma, writes } = makePrisma(coupons, rows, { counterAbsent: ["absent-1", "absent-2"] });
    // The seed writes through to the same store the compare-and-set does, so the
    // coupon stops differing after it.
    prisma.$runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.find === "discount_codes") {
        const id = command.filter._id.$oid;
        return {
          cursor: { firstBatch: ["absent-1", "absent-2"].includes(id) ? [{ _id: id }] : [] },
        };
      }
      if (command?.update === "discount_codes") {
        const filter = command.updates[0].q;
        const target = coupons.find((coupon) => coupon.id === filter._id.$oid);
        if (!target || target.usedCount !== null) return { nModified: 0 };
        target.usedCount = command.updates[0].u.$set.usedCount;
        return { nModified: 1 };
      }
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    });
    const logger = makeLogger();

    const runs = [];
    for (let index = 0; index < 5; index += 1) {
      runs.push(await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true, maxFixes: 1 }));
    }

    expect(runs.map((run) => run.fixed)).toEqual([1, 1, 1, 1, 0]);
    expect(runs.map((run) => run.seeded)).toEqual([1, 1, 0, 0, 0]);
    expect(runs.every((run) => run.unwritable === 0)).toBe(true);
    expect(writes.map((write) => write.where.id)).toEqual(["code-1", "code-2"]);
    expect(coupons.map((coupon) => coupon.usedCount)).toEqual([1, 1, 1, 1]);
    // The figure it reports is the total that differs, which is known without
    // checking each one; the slice is what the run writes.
    expect(runs[0].stopped).toContain("4 coupons differ in total");
    expect(runs[0].stopped).toContain("this run rewrites the first 1 it can");
    expect(runs[4].stopped).toBeUndefined();
  });

  it("sets a counter that is stored as zero", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: 0 }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 });

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(result.fixed).toBe(1);
    expect(coupons[0].usedCount).toBe(2);
  });
});

describe("a counter that was never written", () => {
  // The reconcile exists to repair the counter, and the one row it could not repair was
  // the one with no counter at all: an absent field matches no compare-and-set, so every
  // hourly run counted the coupon as unwritable and printed "run the backfill script" -
  // reporting the problem forever with the remedy named and never applied. The seed is the
  // same raw $set the completion path already uses: `usedCount: null` matches the absent
  // field, and the write is conditioned on it, so a counter that appears between the read
  // and the write is left to the next run.
  const seedCalls = (prisma: any) =>
    prisma.$runCommandRaw.mock.calls
      .map(([command]: any[]) => command)
      .filter((command: any) => command?.update === "discount_codes");

  it("seeds it from the row count instead of reporting it as unwritable", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma } = makePrisma(coupons, { "code-1": 3 }, { counterAbsent: true });
    // The seed's answer: one document modified.
    prisma.$runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.find === "discount_codes") return { cursor: { firstBatch: [{ _id: "found" }] } };
      if (command?.update === "discount_codes") return { nModified: 1 };
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

    const seeds = seedCalls(prisma);
    expect(seeds).toHaveLength(1);
    expect(seeds[0]).toEqual({
      update: "discount_codes",
      updates: [{ q: { _id: { $oid: "code-1" }, usedCount: null }, u: { $set: { usedCount: 3 } }, multi: false }],
    });
    expect(result).toMatchObject({ differing: 1, fixed: 1, seeded: 1, unwritable: 0 });
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("seeded"));
    // The remedy the job used to print every hour is not printed for a row it repaired.
    expect(logger.error).not.toHaveBeenCalledWith(
      expect.stringContaining("scripts/backfill-legacy-defaults.mjs"),
    );
  });

  it("counts it as one a dry run would fix, and writes nothing", async () => {
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma } = makePrisma(coupons, { "code-1": 3 }, { counterAbsent: true });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: false });

    expect(result).toMatchObject({ differing: 1, wouldFix: 1, fixed: 0, seeded: 0, unwritable: 0 });
    expect(seedCalls(prisma)).toHaveLength(0);
  });

  it("leaves it for the next run when the seed loses the row", async () => {
    // A counter that appeared between the read and the write: the filter does not match,
    // nothing is modified, and the run says so rather than claiming a repair.
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma } = makePrisma(coupons, { "code-1": 3 }, { counterAbsent: true });
    prisma.$runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.find === "discount_codes") return { cursor: { firstBatch: [{ _id: "found" }] } };
      if (command?.update === "discount_codes") return { nModified: 0 };
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    });
    const logger = makeLogger();

    const result = await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({ fixed: 0, seeded: 0, unwritable: 1 });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("next run"));
  });

  it("writes the counted rows and nothing else, and says so in its output", async () => {
    // Held claims are not part of this figure. A claim in flight has no redemption row,
    // and the counter only rises: adding a claim would set the counter above the rows it
    // can ever match, so an expired claim would refuse a real buyer a coupon for good.
    const coupons: Coupon[] = [{ id: "code-1", discountCode: "SAVE10", usedCount: null }];
    const { prisma } = makePrisma(coupons, { "code-1": 2 }, { counterAbsent: true });
    prisma.$runCommandRaw.mockImplementation(async (command: any) => {
      if (command?.find === "discount_codes") return { cursor: { firstBatch: [{ _id: "found" }] } };
      if (command?.update === "discount_codes") return { nModified: 1 };
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    });
    const logger = makeLogger();

    await reconcileCouponUsage({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(seedCalls(prisma)[0].updates[0].u.$set).toEqual({ usedCount: 2 });
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("a claim in flight is not in the figure"));
  });
});

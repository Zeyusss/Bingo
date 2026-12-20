// The reserved stock reconcile keeps products.reservedStock in step with the
// held reservation rows. These tests run it against an in-memory store shaped the
// way Prisma actually answers: `groupBy` returning `productId` as a string with
// `_sum.quantity`, and `updateMany` returning `{ count }`. A raw aggregate or a
// raw update would fail here rather than pass on a mock that agrees with it.
import {
  reconcileReservedStock,
  MAX_STOCK_FIXES_PER_RUN,
  MAX_EXCESS_SAMPLES,
} from "../../apps/order-service/src/utils/stock-reconcile";
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

type Product = { id: string; title: string; reservedStock?: number | null };

const makePrisma = (
  products: Product[],
  heldByProduct: Record<string, number>,
  {
    counterAbsent = false,
    lostRows = [] as Array<{ quantity: number; lostAt: Date }>,
  }: {
    counterAbsent?: boolean | string[];
    lostRows?: Array<{ quantity: number; lostAt: Date }>;
  } = {},
) => {
  const writes: any[] = [];
  const prisma = {
    stock_reservations: {
      // The rows whose commit took its units from available stock. Counted into
      // the report beside the excess they explain.
      aggregate: jest.fn(async () => ({
        _count: { _all: lostRows.length },
        _sum: { quantity: lostRows.reduce((sum, row) => sum + row.quantity, 0) },
      })),
      count: jest.fn(async (args: any) => {
        const since = args?.where?.reservationLostAt?.gte;
        return since
          ? lostRows.filter((row) => row.lostAt >= since).length
          : lostRows.length;
      }),
      groupBy: jest.fn(async () =>
        Object.entries(heldByProduct).map(([productId, quantity]) => ({
          productId,
          _sum: { quantity },
        })),
      ),
    },
    products: {
      findMany: jest.fn(async () => products),
      updateMany: jest.fn(async (args: any) => {
        writes.push(args);
        const target = products.find((product) => product.id === args.where.id);
        if (!target) return { count: 0 };
        // The write is conditional on the value that was read.
        if (target.reservedStock !== args.where.reservedStock) return { count: 0 };
        if (args.data.stock !== undefined) {
          throw new Error("the reconcile must never move available stock");
        }
        target.reservedStock =
          (target.reservedStock ?? 0) + (args.data.reservedStock?.increment ?? 0);
        return { count: 1 };
      }),
    },
    $runCommandRaw: jest.fn(async (command: any) => {
      // One find for the whole set of products whose counter reads 0, answering
      // the way Mongo does: a cursor whose first batch carries the ids.
      if (command?.find === "products") {
        const ids: string[] = (command?.filter?._id?.$in ?? []).map((entry: any) => entry?.$oid);
        if (command?.filter?.reservedStock !== null) {
          throw new Error("the absent-counter find must filter on a null reservedStock");
        }
        const absent = Array.isArray(counterAbsent)
          ? ids.filter((id) => counterAbsent.includes(id))
          : counterAbsent
            ? ids
            : [];
        // The way Mongo answers: at most `batchSize` documents in the first
        // batch, 101 by default, and the rest behind a cursor this code does not
        // drain. A mock that always returned everything could not see a batch
        // boundary, which is exactly the bug this shape catches.
        const limit = Number(command?.batchSize ?? 101);
        const firstBatch = absent.slice(0, limit).map((id) => ({ _id: { $oid: id } }));
        // A cursor id when more documents wait, the way Mongo answers. Nothing
        // here drains it, which is why the find asks for one batch the size of
        // the set.
        const truncated = absent.length > firstBatch.length;
        return {
          // A non-zero cursor id when more documents wait, the way Mongo answers.
          cursor: { firstBatch, id: truncated ? 42 : 0, ns: "bingo.products" },
        };
      }
      throw new Error(`raw command not expected: ${JSON.stringify(command).slice(0, 120)}`);
    }),
  };
  return { prisma, writes };
};

const makeLogger = () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() });

describe("reconcileReservedStock", () => {
  it("reports a product whose counter is short of its held rows, and writes nothing on a dry run", async () => {
    const { prisma, writes } = makePrisma(
      [{ id: "p1", title: "Lamp", reservedStock: 2 }],
      { p1: 5 },
    );
    const logger = makeLogger();

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: false });

    expect(result).toMatchObject({
      checked: 1,
      differing: 1,
      fixed: 0,
      wouldFix: 1,
      excessProducts: 0,
      danglingRows: 0,
    });
    expect(writes).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("stores 2, held rows say 5 (+3)"),
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Reserved stock reconcile: checked 1 product, 1 short of their held rows, 1 would be fixed"),
    );
  });

  it("raises the counter by the shortfall, conditional on the value it read", async () => {
    const products: Product[] = [{ id: "p1", title: "Lamp", reservedStock: 2 }];
    const { prisma, writes } = makePrisma(products, { p1: 5 });

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(result.fixed).toBe(1);
    expect(writes).toEqual([
      { where: { id: "p1", reservedStock: 2 }, data: { reservedStock: { increment: 3 } } },
    ]);
    expect(products[0].reservedStock).toBe(5);
  });

  it("never moves available stock, however short the counter is", async () => {
    const { prisma, writes } = makePrisma([{ id: "p1", title: "Lamp", reservedStock: 0 }], {
      p1: 4,
    });

    await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(writes).toHaveLength(1);
    // The mock throws if any write touches stock, so reaching here proves it did not.
    expect(writes[0].data).toEqual({ reservedStock: { increment: 4 } });
  });

  it("leaves a product that changed while the run was working for the next run", async () => {
    const products: Product[] = [{ id: "p1", title: "Lamp", reservedStock: 2 }];
    const { prisma } = makePrisma(products, { p1: 5 });
    // A reserve lands between the read and the write: the conditional filter misses.
    prisma.products.updateMany.mockImplementationOnce(async () => ({ count: 0 }));

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(result.fixed).toBe(0);
    expect(result.differing).toBe(1);
    expect(products[0].reservedStock).toBe(2);
  });

  it("reports a counter above its held rows and never writes it, because an excess is expected on the legacy path", async () => {
    const { prisma, writes } = makePrisma(
      [{ id: "p1", title: "Lamp", reservedStock: 7 }],
      { p1: 2 },
    );
    const logger = makeLogger();

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({
      differing: 0,
      fixed: 0,
      excessProducts: 1,
      excessUnits: 5,
    });
    expect(writes).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("1 product holds more than their rows (5 units, left alone"),
    );
  });

  it("reports held rows pointing at a product that no longer exists and leaves them alone", async () => {
    const { prisma, writes } = makePrisma([], { gone: 3 });
    const logger = makeLogger();

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({ danglingRows: 1, danglingUnits: 3, differing: 0 });
    expect(writes).toHaveLength(0);
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining("3 held units point at product gone, which no longer exists"),
    );
  });

  it("counts a product with no reservedStock as unwritable and names the script that repairs it", async () => {
    const { prisma, writes } = makePrisma([{ id: "p1", title: "Lamp" }], { p1: 4 }, {
      counterAbsent: true,
    });
    const logger = makeLogger();

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({ differing: 1, fixed: 0, unwritable: 1 });
    expect(writes).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Run scripts/backfill-product-counters.mjs"),
    );
    expect(result.stopped).toContain("the rest cannot be written by this job");
  });

  it("rewrites a slice when the backlog is past the ceiling, and says how many wait", async () => {
    const products: Product[] = Array.from({ length: 60 }, (_, index) => ({
      id: `p${index}`,
      title: `Product ${index}`,
      reservedStock: 0,
    }));
    const held: Record<string, number> = {};
    for (const product of products) held[product.id] = 2;
    const { prisma, writes } = makePrisma(products, held);

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(MAX_STOCK_FIXES_PER_RUN).toBe(50);
    expect(writes).toHaveLength(50);
    expect(result.fixed).toBe(50);
    expect(result.stopped).toContain("60 products are short of their held rows, more than the 50 a run may rewrite");
    expect(result.stopped).toContain("the rest wait for the next");
  });

  it("changes nothing on a second run", async () => {
    const products: Product[] = [{ id: "p1", title: "Lamp", reservedStock: 1 }];
    const { prisma } = makePrisma(products, { p1: 4 });

    const first = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });
    const second = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(first.fixed).toBe(1);
    expect(second).toMatchObject({ differing: 0, fixed: 0 });
    expect(second.stopped).toBeUndefined();
    expect(products[0].reservedStock).toBe(4);
  });

  it("counts an unwritable product past the slice, so the number an operator reads is the real one", async () => {
    const products: Product[] = [
      { id: "p1", title: "Fixable one", reservedStock: 0 },
      { id: "p2", title: "Fixable two", reservedStock: 0 },
      { id: "p3", title: "Needs the backfill" },
    ];
    const { prisma, writes } = makePrisma(
      products,
      { p1: 1, p2: 1, p3: 2 },
      { counterAbsent: ["p3"] },
    );

    const result = await reconcileReservedStock({
      prisma: asPrismaClient(prisma),
      logger: makeLogger(),
      apply: true,
      maxFixes: 1,
    });

    // The slice holds one product; the unwritable one is past it and still counted.
    expect(writes).toHaveLength(1);
    expect(result).toMatchObject({ differing: 3, fixed: 1, unwritable: 1 });
  });

  it("fixes the short product and only reports the surplus one in the same run", async () => {
    const products: Product[] = [
      { id: "short", title: "Lamp", reservedStock: 2 },
      { id: "surplus", title: "Rug", reservedStock: 7 },
    ];
    const { prisma, writes } = makePrisma(products, { short: 5, surplus: 2 });

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(writes).toHaveLength(1);
    expect(writes[0].where).toEqual({ id: "short", reservedStock: 2 });
    expect(result).toMatchObject({
      differing: 1,
      fixed: 1,
      excessProducts: 1,
      excessUnits: 5,
      excessSamples: [{ id: "surplus", title: "Rug", stored: 7, held: 2 }],
    });
  });

  it("names at most ten of the surplus products and counts every one of them", async () => {
    const products: Product[] = Array.from({ length: 12 }, (_, index) => ({
      id: `s${index}`,
      title: `Surplus ${index}`,
      reservedStock: 5,
    }));
    const { prisma, writes } = makePrisma(products, {});
    const logger = makeLogger();

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(MAX_EXCESS_SAMPLES).toBe(10);
    expect(result.excessSamples).toHaveLength(10);
    expect(result).toMatchObject({ excessProducts: 12, excessUnits: 60, fixed: 0 });
    expect(writes).toHaveLength(0);
    const sampleLines = logger.warning.mock.calls.filter(([line]: [string]) =>
      line.includes("beyond its rows"),
    );
    expect(sampleLines).toHaveLength(10);
  });

  it("writes nothing when the ceiling is zero, even with a short product waiting", async () => {
    const { prisma, writes } = makePrisma([{ id: "p1", title: "Lamp", reservedStock: 0 }], {
      p1: 3,
    });

    const result = await reconcileReservedStock({
      prisma: asPrismaClient(prisma),
      logger: makeLogger(),
      apply: true,
      maxFixes: 0,
    });

    expect(writes).toHaveLength(0);
    expect(result).toMatchObject({ differing: 1, fixed: 0 });
    expect(result.stopped).toContain("more than the 0 a run may rewrite");
  });

  it("asks about every absent counter in one round trip, however many there are", async () => {
    const products: Product[] = Array.from({ length: 5 }, (_, index) => ({
      id: `p${index}`,
      title: `Product ${index}`,
    }));
    const held: Record<string, number> = {};
    for (const product of products) held[product.id] = 2;
    const { prisma, writes } = makePrisma(products, held, {
      counterAbsent: products.map((product) => product.id),
    });

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(prisma.$runCommandRaw).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ differing: 5, unwritable: 5, fixed: 0 });
    expect(writes).toHaveLength(0);
  });

  it("counts every absent counter past Mongo's 101-document batch, and logs no race that did not happen", async () => {
    const products: Product[] = Array.from({ length: 150 }, (_, index) => ({
      id: `p${index}`,
      title: `Product ${index}`,
    }));
    const held: Record<string, number> = {};
    for (const product of products) held[product.id] = 2;
    const { prisma, writes } = makePrisma(products, held, {
      counterAbsent: products.map((product) => product.id),
    });
    const logger = makeLogger();

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({ differing: 150, unwritable: 150, fixed: 0 });
    expect(writes).toHaveLength(0);
    const raceLines = logger.warning.mock.calls.filter(([line]: [string]) =>
      line.includes("changed while the run was working"),
    );
    expect(raceLines).toHaveLength(0);
  });

  it("leaves a product with no held rows and a zero counter alone", async () => {
    const { prisma, writes } = makePrisma([{ id: "p1", title: "Lamp", reservedStock: 0 }], {});

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger: makeLogger(), apply: true });

    expect(result).toMatchObject({ checked: 1, differing: 0, excessProducts: 0, fixed: 0 });
    expect(writes).toHaveLength(0);
  });

  it("does not believe a held count beyond the plausible ceiling", async () => {
    const { prisma, writes } = makePrisma([{ id: "p1", title: "Lamp", reservedStock: 0 }], {
      p1: 100001,
    });
    const logger = makeLogger();

    const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: true });

    expect(result).toMatchObject({ differing: 0, fixed: 0 });
    expect(writes).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("100001 held units, which is not believable"),
    );
  });
});

it("counts the reservations that lost their counter conversion, beside the excess they explain", async () => {
  // The marker on the row is what makes the phantom units in reservedStock
  // attributable, and a count in the same report is what makes anyone look at it.
  const recent = new Date(Date.now() - 60 * 60 * 1000);
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const { prisma } = makePrisma(
    [{ id: "p1", title: "Shirt", reservedStock: 5 }],
    {},
    {
      lostRows: [
        { quantity: 2, lostAt: recent },
        { quantity: 1, lostAt: old },
      ],
    },
  );
  const logger = makeLogger();

  const result = await reconcileReservedStock({ prisma: asPrismaClient(prisma), logger, apply: false });

  expect(result.lostReservations).toBe(2);
  expect(result.lostUnits).toBe(3);
  expect(result.lostReservationsLastDay).toBe(1);
  expect(logger.info).toHaveBeenCalledWith(
    expect.stringContaining("counter conversions lost: 2 (3 units, 1 in the last day"),
  );
});

// The refund-owed backfill: what it prices a queued row at, and what it leaves behind.
//
// Three defects, all of them about meaning rather than arithmetic. The case was read only inside
// the `manual_pending` branch, so a `manual` row landed on the order total whatever its case said.
// The case read was `decisionAmountMinor: { gt: 0 }` with `ownerAmount > 0` beside it, so a case
// that recorded ZERO was treated exactly like a case that recorded nothing - "nobody priced this"
// and "somebody priced this at nothing" are different facts. And the only write was the figure
// itself, so a row this pass priced was byte-identical to a row a person priced at the full total:
// "has this run" was unanswerable from the data.
//
// The census on the landing database found no mispriced row, so this is the code and not a data
// repair - but the marker is what a later repair would select on, which is why it cannot wait for
// instances to appear.
const { capFor } = require("../../scripts/backfill-refund-owed.js");

// The double reads the where it is given rather than returning a canned row: the defect this file
// exists for is a FILTER (`decisionAmountMinor: { gt: 0 }`) that made a recorded zero invisible, and
// a double that ignores the filter would agree with either version of the code. The first version
// of this file did exactly that, and the mutation that restored `gt: 0` passed.
const matchesAmountFilter = (value: any, filter: any) => {
  if (!filter) return true;
  if (value === null || value === undefined) return false;
  if (typeof filter.gt === "number") return Number(value) > filter.gt;
  if (typeof filter.gte === "number") return Number(value) >= filter.gte;
  return true;
};

const client = (cases: any[] = []) => ({
  order_cases: {
    findFirst: jest.fn(async ({ where }: any) => {
      const match = cases
        .filter((c) => c.orderId === where.orderId)
        .filter((c) => matchesAmountFilter(c.decisionAmountMinor, where.decisionAmountMinor))
        .sort((a, b) => (a.updatedAt ?? 0) < (b.updatedAt ?? 0) ? 1 : -1)[0];
      return match ? { id: match.id, decisionAmountMinor: match.decisionAmountMinor } : null;
    }),
  },
});

const order = (over: any = {}) => ({ id: "order-1", refundStatus: "manual_pending", total: 500, ...over });
const owner = (amountMinor: any) => ({ id: "case-owner", decisionAmountMinor: amountMinor });

describe("the cap a queued row is given", () => {
  it("reads the case for a manual row, which used to skip the read entirely", async () => {
    // The same order priced two ways depending on which queued status it happened to hold.
    const prisma = client([{ id: "case-1", orderId: "order-1", decisionAmountMinor: 12_00 }]);
    const priced = await capFor({ prisma, order: order({ refundStatus: "manual" }), owner: null });

    expect(priced.owedMinor).toBe(1200);
    expect(priced.sourceKind).toBe("case");
    expect(prisma.order_cases.findFirst).toHaveBeenCalled();
  });

  it("keeps a recorded zero instead of falling through to the order total", async () => {
    // The owner case recorded nothing, and the only other case on the order recorded zero: a
    // person priced this at nothing, which is not the same as nobody pricing it.
    const prisma = client([{ id: "case-2", orderId: "order-1", decisionAmountMinor: 0 }]);
    const priced = await capFor({ prisma, order: order(), owner: null });

    expect(priced.owedMinor).toBe(0);
    expect(priced.sourceKind).toBe("case");
  });

  it("keeps a recorded zero on the owner case too", async () => {
    const priced = await capFor({ prisma: client(), order: order(), owner: owner(0) });

    expect(priced.owedMinor).toBe(0);
    expect(priced.sourceKind).toBe("case");
  });

  it("falls through an owner case that never priced, to a case on the order that did", async () => {
    // The branch the whole distinction turns on: an owner with NO amount must fall through, not
    // read as a recorded zero. The shape that tells the two versions apart is a null owner beside
    // another case that carries one - the case I had before fed owner(0), where both versions
    // agree, so removing the guard left the file green.
    const prisma = client([{ id: "case-2", orderId: "order-1", decisionAmountMinor: 12_00 }]);
    const priced = await capFor({
      prisma,
      order: order(),
      owner: { id: "case-owner", decisionAmountMinor: null },
    });

    expect(priced.owedMinor).toBe(1200);
    expect(priced.source).toContain("case-2");
    expect(priced.sourceKind).toBe("case");
  });

  it("falls back to the order total only when no case recorded an amount, and says so", async () => {
    const priced = await capFor({ prisma: client(), order: order({ refundStatus: "manual", total: 500 }), owner: null });

    expect(priced.owedMinor).toBe(50_000);
    expect(priced.sourceKind).toBe("inferred");
  });

  it("writes the figure AND the marker on the row it prices", async () => {
    // Driven through the script's own loop against a fake client, not grepped: the marker has to
    // arrive on the row, which is the thing a later repair would select on.
    const row = { id: "order-1", refundStatus: "manual_pending", total: 500, isDeleted: false };
    const writes: any[] = [];
    const fake = {
      orders: {
        findMany: jest.fn(async () => [row]),
        updateMany: jest.fn(async (args: any) => {
          writes.push(args);
          return { count: 1 };
        }),
        findRaw: jest.fn(async () => []),
      },
      order_cases: {
        findUnique: jest.fn(async () => ({ id: "case-owner", decisionAmountMinor: null, refundStatus: "manual_pending" })),
        // The settled lookup answers only for the where it is asked about: a fake that returned a
        // row for any where sent the loop down the "already settled" path and priced nothing.
        findFirst: jest.fn(async ({ where }: any) =>
          where?.refundStatus === "manual_settled" ? null : { id: "case-2", decisionAmountMinor: 12_00 },
        ),
      },
      ledger_entries: { findFirst: jest.fn(async () => null) },
      $runCommandRaw: jest.fn(async () => ({ cursor: { firstBatch: [] } })),
    };
    // `--apply` before the module loads: the script reads it once, at require time.
    process.argv = ["node", "script", "--apply"];
    let driven: any;
    jest.isolateModules(() => {
      jest.doMock("@prisma/client", () => ({ PrismaClient: function () { return fake; } }));
      driven = require("../../scripts/backfill-refund-owed.js");
    });
    jest.dontMock("@prisma/client");

    await driven.main();

    const priced = writes.find((w) => w?.data?.refundOwedMinor !== undefined);
    expect(priced.data).toEqual({ refundOwedMinor: 1200, refundOwedSource: "case" });
  });
});

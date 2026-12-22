// The seller's money chart on a shop whose ledger holds a row Prisma cannot read.
//
// The chart's read selects `amountMinor`, `direction` and `createdAt`, and the schema declares
// all three, so a row holding a value of the wrong type makes Prisma throw `P2032` before any row
// arrives. `if (!row.createdAt) continue` in the chart cannot save it: it guards a row that never
// gets that far. On a shop with one such row the money chart answered 500, so the seller asking
// why their balance moved got nothing at all.
//
// The reachable shape here is the amount, not the date. The chart's read filters
// `createdAt: { gte, lte }`, and Mongo brackets a range query to the operand's own type, so a row
// whose createdAt is text or a number is not returned at all and cannot throw on this read - the
// second case below pins that. What the filter cannot exclude is a row inside the window whose
// `amountMinor` is not a number, which is the shape the live data has: rows written outside the
// typed client.
//
// The guard is the wallet's shape: name the unreadable rows by reading ids without the columns
// that cannot convert and then bisecting, build the chart from the rest, and carry the count and
// a sample with the series so a smaller figure has a cause on the page.
//
// The double below models the one thing that makes this class of bug visible and that a plain
// mock cannot: Prisma deserializes only the columns a read selects, so an id-only read succeeds
// on the same row that a read selecting `createdAt` throws on. A mock that answered both the
// same way would pass with the guard deleted.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => {
  const state: any = { ledger: [] };
  const matches = (row: any, where: any = {}): boolean => {
    if (where.shopId !== undefined && row.shopId !== where.shopId) return false;
    if (where.id?.in && !where.id.in.includes(row.id)) return false;
    if (where.id?.notIn && where.id.notIn.includes(row.id)) return false;
    if (where.createdAt?.gte && !(new Date(row.createdAt).getTime() >= where.createdAt.gte.getTime())) return false;
    if (where.createdAt?.lte && !(new Date(row.createdAt).getTime() <= where.createdAt.lte.getTime())) return false;
    return true;
  };
  const pick = (row: any, select: any) =>
    Object.fromEntries(Object.keys(select ?? {}).map((key) => [key, row[key]]));
  const api = {
    payment_drifts: { findMany: jest.fn(async () => []) },
    shops: { findUnique: jest.fn(async () => ({ id: "shop-1" })) },
    orders: { findMany: async () => [] },
    ledger_entries: {
      findMany: jest.fn(async (args: any) => {
        const select = args?.select ?? {};
        const rows = state.ledger.filter((row: any) => matches(row, args?.where));
        // What Prisma does: only the selected columns are deserialized, so a row whose
        // createdAt is not a date throws exactly when a read asks for that column.
        if (
          Object.prototype.hasOwnProperty.call(select, "amountMinor") &&
          rows.some((row: any) => row.amountMinor !== null && typeof row.amountMinor !== "number")
        ) {
          throw Object.assign(
            new Error(
              'Error converting field "amountMinor" of expected non-nullable type "Float", found incompatible value of "500.00"',
            ),
            { code: "P2032" },
          );
        }
        return rows.map((row: any) => pick(row, select));
      }),
    },
  };
  (globalThis as any).__chart = state;
  return { __esModule: true, default: api };
});

import { fetchShopMoneyChart } from "../../apps/seller-service/src/utils/dashboardData";
import { getShopRevenue } from "../../apps/seller-service/src/controllers/seller/analytics";

const state = () => (globalThis as any).__chart;
const dayMs = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * dayMs);
const sum = (series: any[]) =>
  series[0].data.reduce((total: number, point: any) => total + point.y, 0);

const good = (over: Record<string, unknown> = {}) => ({
  id: `ok-${Math.random().toString(16).slice(2)}`,
  shopId: "shop-1",
  amountMinor: 1_000,
  direction: "credit",
  createdAt: daysAgo(2),
  ...over,
});
// The row that cannot be read: inside the window, so the date filter returns it, and carrying an
// amount the schema declares as a number. This is the shape the live data has - rows written
// outside the typed client.
const unreadable = { id: "bad-row-1", shopId: "shop-1", amountMinor: "500.00", direction: "credit", createdAt: daysAgo(2) };

beforeEach(() => {
  state().ledger = [];
  (require("@packages/libs/prisma").default.shops.findUnique as jest.Mock).mockResolvedValue({ id: "shop-1" });
});

it("charts the rows it can read and names the one it cannot, rather than failing the page", async () => {
  // A second shop's rows sit in the same ledger, one readable and one not: if either read loses
  // its shop scope, the sum below carries shop-2's money and the gap carries its bad row.
  state().ledger = [
    good({ amountMinor: 45_000 }),
    good({ amountMinor: 5_000 }),
    unreadable,
    good({ amountMinor: 900_000, shopId: "shop-2" }),
    { id: "bad-row-2", shopId: "shop-2", amountMinor: "7.00", direction: "credit", createdAt: daysAgo(2) },
  ];

  const money = await fetchShopMoneyChart("seller-1", "30d");

  // The two readable rows are charted: 450 + 50 credited.
  expect(sum(money)).toBe(500);
  // And the unreadable one is on the series as a count and a sample, so the missing 5.00 has a
  // cause the seller can be told about.
  expect(money[0].ledgerGapCount).toBe(1);
  expect(money[0].ledgerGapEntryIds).toEqual(["bad-row-1"]);
});

it("says nothing about a gap on a ledger it could read in full", async () => {
  state().ledger = [good({ amountMinor: 1_000 })];

  const money = await fetchShopMoneyChart("seller-1", "7d");

  expect(sum(money)).toBe(10);
  expect(money[0].ledgerGapCount).toBe(0);
  expect(money[0].ledgerGapEntryIds).toEqual([]);
});

it("cannot be reached through the date filter by a bad date, which is why the amount is the shape", async () => {
  // A row outside the window carrying text in createdAt is not returned by the read at all: Mongo
  // brackets a range query to the operand's type. So this reader does not throw on it, and the
  // guard is not what keeps it out.
  state().ledger = [good({ amountMinor: 1_000 }), { id: "bad-date", shopId: "shop-1", amountMinor: 500, direction: "credit", createdAt: "not a date" }];

  const money = await fetchShopMoneyChart("seller-1", "30d");

  expect(sum(money)).toBe(10);
  expect(money[0].ledgerGapCount).toBe(0);
});

it("does not answer a different failure as if it were a bad row", async () => {
  const prisma = require("@packages/libs/prisma").default;
  prisma.ledger_entries.findMany.mockImplementationOnce(async () => {
    throw Object.assign(new Error("connection reset"), { code: "P1001" });
  });

  await expect(fetchShopMoneyChart("seller-1", "30d")).rejects.toThrow("connection reset");
});

it("answers the endpoint with the chart and the gap rather than a 500", async () => {
  state().ledger = [good({ amountMinor: 2_000 }), unreadable];
  let body: any;
  const res: any = { status: () => ({ json: (value: any) => { body = value; } }) };

  await getShopRevenue({ seller: { id: "seller-1" }, query: { period: "30d", series: "money" } }, res, (error: any) => {
    throw error;
  });

  expect(body[0].id).toBe("money");
  expect(body[0].ledgerGapCount).toBe(1);
});

it("asks for this shop's rows and this shop's ids, so another shop's ledger cannot be charted", async () => {
  const prisma = require("@packages/libs/prisma").default;
  state().ledger = [good({ amountMinor: 1_000 }), unreadable];

  await fetchShopMoneyChart("seller-1", "30d");

  // The read that builds the chart, and the id-only read that starts the bisection, both name
  // the shop: the clause is a control, not a comment.
  expect(prisma.ledger_entries.findMany).toHaveBeenCalledWith({
    where: { shopId: "shop-1", createdAt: { gte: expect.any(Date), lte: expect.any(Date) } },
    select: { amountMinor: true, direction: true, createdAt: true },
  });
  expect(prisma.ledger_entries.findMany).toHaveBeenCalledWith({
    where: { shopId: "shop-1" },
    select: { id: true },
  });
});

it("does not record a bad row when the bisection itself fails for another reason", async () => {
  const prisma = require("@packages/libs/prisma").default;
  state().ledger = [good({ amountMinor: 1_000 }), unreadable];

  // The chart's read fails on the unreadable row, as it does above; then the bisection's own
  // read fails for a reason that is not a conversion failure. Without the guard there, that
  // transient fault is written down as a malformed row: the chart is built without rows that
  // were never bad, and a seller's money figure quietly gains a gap it cannot explain.
  // Each read is answered by what it asks for, not by its turn: the chart's read and its re-read
  // select the chart's columns, the id-only read returns the ids, and the probe - the one read
  // that selects both the id and the chart's columns - is the one that fails.
  prisma.ledger_entries.findMany.mockImplementation(async (args: any) => {
    const keys = Object.keys(args?.select ?? {});
    const asksForChart = keys.includes("amountMinor");
    const asksForId = keys.includes("id");
    if (asksForChart && asksForId) throw Object.assign(new Error("connection reset"), { code: "P1001" });
    if (asksForId) return [{ id: "bad-row-1" }];
    throw Object.assign(
      new Error('Error converting field "amountMinor" of expected non-nullable type "Float", found incompatible value of "500.00"'),
      { code: "P2032" },
    );
  });

  await expect(fetchShopMoneyChart("seller-1", "30d")).rejects.toThrow("connection reset");
});

// The two chart sites are gated on the failure naming no column, because neither has a gap read to
// ask a second question with. A malformed id raises P2023 and names no column at all: it is about
// the request, not about a value in a row, and both arms below would otherwise turn it into a page
// that says a row could not be read.
it("does not answer a request fault as a row it cannot read", async () => {
  const prisma = require("@packages/libs/prisma").default;
  state().ledger = [good(), unreadable];
  const malformedId = Object.assign(
    new Error("Malformed ObjectID: invalid character 'x' was found in the provided string."),
    { code: "P2023" },
  );
  // The chart's own read fails; everything after it answers with nothing, so the only way this
  // case can reject is the gate. Without it the route builds a chart of no rows and no gap, which
  // is a page that says a seller's ledger is empty when the read was refused.
  let first = true;
  prisma.ledger_entries.findMany.mockImplementation(async () => {
    if (first) {
      first = false;
      throw malformedId;
    }
    return [];
  });

  await expect(fetchShopMoneyChart("seller-1", "30d")).rejects.toBe(malformedId);
});

it("does not bisect on a request fault, so no row is recorded as unreadable", async () => {
  const prisma = require("@packages/libs/prisma").default;
  state().ledger = [good(), unreadable];
  const malformedId = Object.assign(
    new Error("Malformed ObjectID: invalid character 'x' was found in the provided string."),
    { code: "P2023" },
  );
  // The chart's read fails on the unreadable row, as it does above; the id-only read answers; and
  // the probe - the one read that asks for the id and the chart's columns together - carries the
  // malformed id. Without the gate the bisection walks it down to a single id and records a row
  // that is fine as unreadable.
  prisma.ledger_entries.findMany.mockImplementation(async (args: any) => {
    const keys = Object.keys(args?.select ?? {});
    const asksForChart = keys.includes("amountMinor");
    const asksForId = keys.includes("id");
    if (asksForChart && asksForId) throw malformedId;
    if (asksForId) return [{ id: "bad-row-1" }];
    throw Object.assign(
      new Error('Error converting field "amountMinor" of expected non-nullable type "Float", found incompatible value of "500.00"'),
      { code: "P2032" },
    );
  });

  await expect(fetchShopMoneyChart("seller-1", "30d")).rejects.toBe(malformedId);
});

it("answers a seller with no shop in the same shape, so a reader never tests for the field", async () => {
  const prisma = require("@packages/libs/prisma").default;
  prisma.shops.findUnique.mockResolvedValue(null);

  const money = await fetchShopMoneyChart("seller-1", "30d");

  expect(sum(money)).toBe(0);
  expect(money[0].ledgerGapCount).toBe(0);
  expect(money[0].ledgerGapEntryIds).toEqual([]);
});

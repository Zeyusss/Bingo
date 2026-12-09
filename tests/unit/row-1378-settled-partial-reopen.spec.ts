// Row 1378: the state a settled partial inside a hand payout leaves behind.
//
// The claim is a chain: an order whose refundedMinor is a settled partial plus an
// amount a case is holding, a case in manual_pending whose decision amount equals
// that committed figure, and then a reopen. The reopen releases the case's hold,
// so refundedMinor comes back off and refundSettledMinor - the money that really
// went back - is deliberately left where it is.
//
// What this file measures is the row after that reopen, and what the seller's own
// pricing figure says about it. It is a measurement, not a fix.
jest.mock("@packages/libs/prisma", () => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = {
    orders: [],
    order_cases: [],
    help_requests: [],
    case_events: [],
    ledger_entries: [],
    withdrawal_requests: [],
    shops: [],
    users: [],
    notifications: [],
  };
  const isCondition = (value: any) =>
    value !== null && typeof value === "object" && !(value instanceof Date) && !Array.isArray(value);
  const matchValue = (rowValue: any, condition: any): boolean => {
    if (condition === null) return rowValue === null || rowValue === undefined;
    if (isCondition(condition)) {
      if ("isSet" in condition) return condition.isSet ? rowValue != null : rowValue == null;
      if ("in" in condition) return condition.in.includes(rowValue);
      if ("notIn" in condition) return !condition.notIn.includes(rowValue);
      if ("not" in condition) return rowValue !== condition.not;
      throw new Error(`row store: unsupported condition ${JSON.stringify(condition)}`);
    }
    return rowValue === condition;
  };
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, condition]) => {
      if (key === "AND") return ([] as Row[]).concat(condition).every((clause) => matches(row, clause));
      if (key === "OR") return ([] as Row[]).concat(condition).some((clause) => matches(row, clause));
      if (key === "NOT") return !matches(row, condition);
      return matchValue(row[key], condition);
    });
  let sequence = 0;
  const model = (name: string) => {
    const rows = () => tables[name];
    const find = (where: Row) => rows().find((row) => matches(row, where));
    const write = (row: Row, data: Row) => {
      Object.entries(data).forEach(([key, value]) => {
        // The reopen's release is a decrement, which the store has to apply the way
        // the database would: the value it writes is the one the row holds minus the
        // amount, and a store that ignored it would report the pre-release figure.
        if (isCondition(value) && "decrement" in value) row[key] = Number(row[key] ?? 0) - Number(value.decrement);
        else if (isCondition(value) && "increment" in value) row[key] = Number(row[key] ?? 0) + Number(value.increment);
        else row[key] = value;
      });
      return row;
    };
    return {
      findUnique: async ({ where }: any) => {
        const row = find(where);
        return row ? { ...row } : null;
      },
      findFirst: async ({ where }: any = {}) => {
        const row = find(where);
        return row ? { ...row } : null;
      },
      findMany: async ({ where }: any = {}) =>
        rows().filter((row) => matches(row, where)).map((row) => ({ ...row })),
      create: async ({ data }: any) => {
        const row = { id: data.id ?? `${name}-${++sequence}`, ...data };
        rows().push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = find(where);
        if (!row) throw new Error(`row store: ${name} update matched no row`);
        return { ...write(row, data) };
      },
      updateMany: async ({ where, data }: any) => {
        const hit = rows().filter((row) => matches(row, where));
        hit.forEach((row) => write(row, data));
        return { count: hit.length };
      },
      count: async ({ where }: any = {}) => rows().filter((row) => matches(row, where)).length,
    };
  };
  const client: any = {};
  Object.keys(tables).forEach((name) => {
    client[name] = model(name);
  });
  client.$transaction = async (fn: any) => {
    const snapshot = JSON.parse(JSON.stringify(tables));
    try {
      return await fn(client);
    } catch (error) {
      Object.keys(tables).forEach((name) => {
        tables[name] = snapshot[name];
      });
      throw error;
    }
  };
  client.__seed = (rows: Record<string, Row[]>) => {
    Object.keys(tables).forEach((name) => {
      tables[name] = rows[name] ?? [];
    });
  };
  client.__rows = (name: string) => tables[name];
  return { __esModule: true, default: client };
});

// The seller's wallet guard is not what this row is about: it answers "would
// re-holding this order put the wallet into debt", and the fixture holds the
// earning, so the answer here is no. Mocked so the reopen is driven for its
// release arithmetic rather than for the ledger maths, which has its own specs.
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  readShopLedger: jest.fn(async () => [
    { orderId: "order-1", entryType: "sale_earning", amountMinor: 8000, availableAt: new Date("2026-01-01T00:00:00Z") },
  ]),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerInTransaction: jest.fn(),
  syncSellerLedgerQuietly: jest.fn(),
}));

const prisma = require("@packages/libs/prisma").default;
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");
const { netRevenueOf, reportedRevenueOf } = require("@packages/utils/order-status");

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// The state row 1378 describes, built by hand because no single writer makes it:
// a settled partial of 30.00 inside a committed figure of 80.00, and a case
// holding the whole 80.00 in manual_pending.
const settledPartial = 3000;
const owedByCase = 5000;
const orderRow = (over: Record<string, any> = {}) => ({
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  total: 80,
  status: "Pending",
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  refundedMinor: settledPartial + owedByCase,
  refundSettledMinor: settledPartial,
  refundSettledBaseMinor: 0,
  refundOwedMinor: owedByCase,
  refundStatus: "manual_pending",
  refundNotifiedAt: new Date("2026-12-01T00:00:00Z"),
  fundsFrozenAt: new Date("2026-12-01T00:00:00Z"),
  openCaseId: "case-1",
  ...over,
});

const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_as_described",
  status: "decided",
  decidedAt: new Date("2026-12-02T00:00:00Z"),
  decisionAmountMinor: settledPartial + owedByCase,
  refundStatus: "manual_pending",
  refundReference: null,
  ...over,
});

describe("row 1378: a reopen over a hand payout that has a settled partial inside it", () => {
  it("releases the case's hold and leaves the settled money standing on its own", async () => {
    prisma.__seed({
      orders: [orderRow()],
      order_cases: [caseRow()],
      shops: [{ id: "shop-1", sellerId: "seller-1" }],
      users: [{ id: "admin-1", role: "admin", isDeleted: false, isBlocked: false }],
    });

    const res = makeRes();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" } } as any, res, jest.fn());

    const order = prisma.__rows("orders")[0];
    const openedCase = prisma.__rows("order_cases")[0];

    // What the reopen did, before any pricing question: the hold is gone, the
    // committed figure is off by the case's amount, and the settled marker - which
    // releaseRefundedMinor deliberately does not touch - still says 30.00 went back.
    expect(openedCase.status).toBe("open");
    expect(order.refundedMinor).toBe(0);
    expect(order.refundSettledMinor).toBe(settledPartial);
    expect(order.refundStatus).toBeNull();

    // What the seller's screens price this row at. The money that went back is in
    // the marker and nowhere else now, and the pricing figure reads the marker, so
    // the settled partial still comes off.
    expect(netRevenueOf(order)).toBe(50);
    expect(reportedRevenueOf(order)).toBe(50);
  });

  // The guard line the register wants on this row's tail: a row that reads "refunded"
  // with nothing committed is priced at the whole order, because the refunded arm
  // subtracts `refundedMinor` and 0 is not absent. Measured rather than read, so the
  // register's last line is a number: this is the state the fill at orders.ts:4996
  // would leave behind if it skipped a row whose committed figure was 0.
  it("prices a refunded row with nothing committed at the whole order, which is the guard's reason", () => {
    const nothingCommitted = { total: 80, refundStatus: "refunded", refundedMinor: 0, refundSettledMinor: null };
    const absent = { total: 80, refundStatus: "refunded", refundedMinor: null, refundSettledMinor: null };
    const partial = { total: 80, refundStatus: "refunded", refundedMinor: 3000, refundSettledMinor: 3000 };

    // The whole order kept on a row the provider refunded, and the money that is
    // recorded as gone still comes off - the difference is 0 versus absent, not 0
    // versus a real amount.
    expect(netRevenueOf(nothingCommitted)).toBe(80);
    expect(netRevenueOf(absent)).toBe(0);
    expect(netRevenueOf(partial)).toBe(50);
  });
});

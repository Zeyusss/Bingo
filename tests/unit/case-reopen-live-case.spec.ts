// Row B (found reviewing 573). setFundsFrozen writes the order's openCaseId
// unconditionally, and reopenCase never read it. Case A decided, a new help request
// opens case B on the same order (the mark is now B's), then an admin reopens A:
// the freeze overwrote the mark with A, leaving two open cases on one order, which
// the open path's own claim exists to prevent. The reopen now claims the mark the
// way the open path does: only while it is unset or already this case's, count
// read, and a miss refuses the reopen with nothing changed. The store below applies
// a transaction only if its callback finishes; the matcher models the filter shapes
// the code uses, not the database.
type Store = { case: any; order: any };

const match = (doc: any, where: any): boolean =>
  Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === "OR") return cond.some((w: any) => match(doc, w));
    if (key === "AND") return cond.every((w: any) => match(doc, w));
    const value = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("isSet" in cond) return cond.isSet ? value !== undefined : value === undefined;
      if ("not" in cond) return cond.not === null ? value != null : value !== cond.not;
    }
    return cond === null ? value == null : value === cond;
  });

// The reopen asks the wallet whether re-holding the order would take back money the
// shop no longer holds. These scenarios are about the case row, so the wallet answers
// "nothing held, nothing to take back".
// The reopen now reaches Redis (it clears the decided marker), so this spec needs a store rather
// than the real client: without one it gets ECONNREFUSED, answers through the route's catch, and
// ioredis holds the process open.
jest.mock("@packages/libs/redis", () => require("../helpers/redis-module-double").redisModuleDouble());
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
}));

jest.mock("@packages/libs/prisma", () => {
  const g: any = global;
  const build = (state: () => Store) => ({
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []),
      update: jest.fn(async ({ data }: any) => Object.assign(state().case, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (state().case.id !== where.id || state().case.status !== where.status) return { count: 0 };
        Object.assign(state().case, data);
        return { count: 1 };
      }),
    },
    orders: {
      findUnique: jest.fn(async () => ({ ...state().order })),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!g.__match(state().order, where)) return { count: 0 };
        Object.assign(state().order, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => Object.assign(state().order, data)),
    },
    case_events: { create: jest.fn(async () => ({})) },
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
    withdrawal_requests: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  });
  const prisma: any = {
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => ({ ...g.__store.case })) },
    $transaction: jest.fn(async (fn: any) => {
      const staged = { case: { ...g.__store.case }, order: { ...g.__store.order } };
      const out = await fn(build(() => staged));
      g.__store = staged;
      return out;
    }),
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));

const redis = require("@packages/libs/redis").default;
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");
const g: any = global;
const T0 = new Date("2026-03-01T00:00:00Z");

const seed = (order: any) => {
  g.__match = match;
  g.__store = {
    case: { id: "case-A", orderId: "order-1", status: "decided", decidedAt: T0, refundStatus: null, decisionAmountMinor: null, fundsFrozenAt: T0 },
    order: { id: "order-1", refundStatus: null, refundedMinor: 0, ...order },
  } as Store;
};

const reopen = async () => {
  const next = jest.fn();
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  await reopenCase({ params: { id: "case-A" }, user: { id: "admin-1" }, body: {} } as any, r, next);
  return { r, next, store: g.__store as Store };
};

describe("reopening a case on an order that another case holds", () => {
  it("refuses, and leaves case B's mark and case A as they were", async () => {
    seed({ fundsFrozenAt: new Date(), openCaseId: "case-B" });
    const { r, store } = await reopen();

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).not.toHaveBeenCalledWith(expect.objectContaining({ reopened: true }));
    expect(store.order.openCaseId).toBe("case-B");
    expect(store.case.status).toBe("decided");
  });

  it("reopens when the order carries no mark", async () => {
    // The marker a decided case leaves, and the reopen that ends that round: planted here so the
    // assertion below can tell a clear that ran from a store that never had anything in it.
    redis.__store.set("case-decision:case-A", "decided");
    seed({ fundsFrozenAt: null, openCaseId: null });
    const { r, store } = await reopen();

    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ reopened: true }));
    // The reopen no longer clears the marker: it stays for the round it ended, and the next decision
    // is admitted because that marker names a round the case has left.
    expect(redis.__store.get("case-decision:case-A")).toBe("decided");
    expect(store.case.status).toBe("open");
    expect(store.order.openCaseId).toBe("case-A");
  });

  it("reopens when the mark on the order is already this case's own", async () => {
    seed({ fundsFrozenAt: T0, openCaseId: "case-A" });
    const { r, store } = await reopen();

    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ reopened: true }));
    expect(store.order.openCaseId).toBe("case-A");
  });
});

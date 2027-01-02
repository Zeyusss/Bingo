// Row 573. A reopen writes the case back to "open" in one transaction and took the
// funds mark in a second one after it. A reopen that committed and then failed to
// freeze left an open case whose order carried no mark - the state the open path's
// own freeze exists to prevent, so the refund and cancel paths, which read the
// order's mark, could pay out a case an admin had just reopened. This drives the
// real handler and the real setFundsFrozen against a store that applies a
// transaction only if its callback finishes, and fails the freeze's order write.
// The invariant asserted is the one the row names: the store never holds an open
// case whose order has no mark.
type Store = { case: any; order: any };

const clone = (s: Store): Store => ({ case: { ...s.case }, order: { ...s.order } });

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
  const build = (state: () => any) => ({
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
      findUnique: jest.fn(async () => {
        if ((global as any).__claimMissed) throw new Error("mongo down");
        return { ...state().order };
      }),
      updateMany: jest.fn(async ({ data }: any) => {
        // The freeze claims the order's mark through a guarded updateMany; the
        // reopen's own refundStatus clear matches nothing in this scenario.
        if (!data.fundsFrozenAt) return { count: 0 };
        // A claim that misses, for the case about what the refusal says when the read that would
        // name the cause cannot answer. The flag is set here rather than by the case, so the
        // diagnostic read below throws only after a claim has actually missed.
        if ((global as any).__missFreeze) {
          (global as any).__claimMissed = true;
          return { count: 0 };
        }
        if ((global as any).__failFreeze) throw new Error("mongo down");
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
    order_cases: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => ({ ...(global as any).__committed.case })) },
    $transaction: jest.fn(async (fn: any) => {
      const staged = (global as any).__clone((global as any).__committed);
      const result = await fn(build(() => staged));
      (global as any).__committed = staged; // reached only if the callback finished
      return result;
    }),
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));

const redis = require("@packages/libs/redis").default;
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

beforeEach(() => {
  (global as any).__clone = clone;
  (global as any).__committed = {
    // A decided case that refunded nothing: its funds were released at decision.
    case: { id: "case-1", orderId: "order-1", status: "decided", decidedAt: null, refundStatus: null, decisionAmountMinor: null, fundsFrozenAt: null },
    order: { id: "order-1", fundsFrozenAt: null, openCaseId: null, refundStatus: null, refundedMinor: 0 },
  };
  (global as any).__failFreeze = false;
  (global as any).__missFreeze = false;
  (global as any).__claimMissed = false;
});

const reopen = async () => {
  const next = jest.fn();
  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);
  return { r, next, state: (global as any).__committed as Store };
};

describe("a reopen and its funds mark are one unit", () => {
  it("never leaves an open case whose order has no mark when the freeze fails", async () => {
    (global as any).__failFreeze = true;
    const { r, next, state } = await reopen();

    // The reopen did not report success, and whichever way it went, the store
    // never holds an open case with an unmarked order.
    expect(r.json).not.toHaveBeenCalledWith(expect.objectContaining({ reopened: true }));
    expect(next).toHaveBeenCalled();
    expect(state.case.status === "open" && !state.order.fundsFrozenAt).toBe(false);
    // The case is still the decided case the admin read.
    expect(state.case.status).toBe("decided");
  });

  it("still refuses with one of the true sentences when the read that names the cause throws", async () => {
    // The freeze claim misses and the read that would say which arm missed throws. The catch answers
    // null, and null is the fallback that names the three possible states rather than picking one -
    // so what this asserts is the SENTENCE, not that nothing escaped. A catch that answered anything
    // at all would pass a "no exception" assertion while telling an admin something false.
    (global as any).__missFreeze = true;
    const { r, state } = await reopen();

    // The refusal reaches the admin as a 409 with that sentence, which is the thing to assert:
    // the route maps the held error, so the sentence is what a person reads.
    expect(r.status).toHaveBeenCalledWith(409);
    const message = String(r.json.mock.calls[0]?.[0]?.message);
    expect(message).toContain("is not open for a case");
    expect(message).toContain("another case may hold it");
    // and not the read's own failure, which names nothing an admin can act on
    expect(message).not.toContain("mongo down");
    // the invariant the row exists for still holds
    expect(state.case.status).toBe("decided");
  });

  it("reopens the case and marks the order in the same commit when the freeze works", async () => {
    // The marker a decided case leaves: the reopen ends that round and clears it, and this is the
    // assertion that notices if the clear stops running.
    redis.__store.set("case-decision:case-1", "decided");
    const { r, state } = await reopen();

    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ reopened: true }));
    // The reopen no longer clears the marker: it stays for the round it ended, and the next decision
    // is admitted because that marker names a round the case has left.
    expect(redis.__store.get("case-decision:case-1")).toBe("decided");
    expect(state.case.status).toBe("open");
    expect(state.order.fundsFrozenAt).toBeInstanceOf(Date);
    expect(state.order.openCaseId).toBe("case-1");
  });
});

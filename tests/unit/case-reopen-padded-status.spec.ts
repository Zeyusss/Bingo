// Row 2077, the second half. The reopen releases the reservation a hand refund was holding
// only when the case's stored status is `manual_pending`, and that gate compared the raw
// string while the two arms above it in the same function trim (cases.ts:1512 and :1538). On
// a case stored as "manual_pending " the release was skipped and the rest of the transaction
// ran anyway: the case row was cleared, the order's status clear matched the literal, and the
// order kept `refundedMinor` carrying the reservation with the case no longer naming the
// amount and the order no longer naming the status. Nothing was left to find it by, and a
// later decision on that order was capped short by the same amount.
//
// The helper the release calls already accepts a padded read - reservationHoldingStatusClause
// adds the stored string when it trims to one of the holding states - so the only thing
// between that row and its money coming back off was the comparison in this handler.
//
// This drives the real reopenCase against a store that applies a transaction only if its
// callback finishes, and asserts the figure rather than the status: on unpatched code the
// reopen reports success and the order keeps the 200.00.
type Store = { case: any; order: any };

const clone = (s: Store): Store => ({ case: { ...s.case }, order: { ...s.order } });

// The reopen asks the wallet whether re-holding the order would take back money the shop no
// longer holds. These scenarios are about the reservation on the order row, so the wallet
// answers "nothing held, nothing to take back".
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

// Enough of the Prisma filter language for the wheres this route writes: plain equality,
// `in`, the absent-or-null OR that `unset` builds, and the AND array that carries it.
function clauseMatches(row: any, key: string, value: any): boolean {
  if (key === "AND") return (value as any[]).every((clause) => matches(row, clause));
  if (key === "OR") return (value as any[]).some((clause) => matches(row, clause));
  if (value && typeof value === "object" && Array.isArray(value.in)) return value.in.includes(row[key]);
  if (value && typeof value === "object" && value.isSet === false) return row[key] === null || row[key] === undefined;
  if (value && typeof value === "object" && "not" in value) return row[key] !== value.not;
  return row[key] === value;
}

function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([key, value]) => clauseMatches(row, key, value));
}

jest.mock("@packages/libs/prisma", () => {
  const build = (state: () => any) => ({
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), aggregateRaw: jest.fn(async () => []),
      findMany: jest.fn(async () => []),
      update: jest.fn(async ({ data }: any) => Object.assign(state().case, data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!matches(state().case, where)) return { count: 0 };
        Object.assign(state().case, data);
        return { count: 1 };
      }),
    },
    orders: {
      findUnique: jest.fn(async ({ select }: any) => {
        const row = state().order;
        return select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (!matches(state().order, where)) return { count: 0 };
        Object.assign(state().order, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => Object.assign(state().order, data)),
    },
    case_events: { create: jest.fn(async () => ({})) },
    // The order's log, for the movement the release appends inside this transaction.
    order_events: {
      create: jest.fn(async (args: any) => args?.data ?? {}),
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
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
    order_cases: { findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async (args: any) => {
        const row = (global as any).__committed.case;
        const select = args?.select;
        return select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };
      }),
    },
    $transaction: jest.fn(async (fn: any) => {
      const staged = (global as any).__clone((global as any).__committed);
      // The handle is marked as the interactive transaction it models: the release appends the
      // movement it made, and the event writer refuses a client it cannot tell from a root one.
      const result = await fn(
        require("../helpers/interactive-transaction-fixture").asTransactionHandle(build(() => staged)),
      );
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
    // A decided cash refund of 200.00 on a 500.00 order: the reservation is on the order's
    // refunded figure and the status is the canonical literal, because the padding on the
    // case row came from outside this tree and the order write did not carry it.
    case: {
      id: "case-1",
      orderId: "order-1",
      status: "decided",
      decidedAt: null,
      decisionAmountMinor: 200_00,
      refundStatus: "manual_pending ",
      refundKey: "case-refund-case-1",
      reopenedAt: null,
      fundsFrozenAt: null,
    },
    order: {
      id: "order-1",
      // The append reads the row's version and snapshot, and the reopen appends the movement its
      // release made. Zero is the version these fixtures model, so the append computes 1 and the
      // shared raw double answers 1.
      stateVersion: 0,
      stateProjection: null,
      lastEventAt: null,
      status: "Paid",
      isDeleted: false,
      fundsFrozenAt: null,
      openCaseId: "case-1",
      refundStatus: "manual_pending",
      refundedMinor: 200_00,
      refundSettledMinor: 0,
      refundSettledBaseMinor: 0,
      refundNotifiedAt: new Date("2026-12-09T06:05:00.000Z"),
      total: 500,
    },
  };
});

const reopen = async () => {
  const next = jest.fn();
  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);
  return { r, next, state: (global as any).__committed as Store };
};

describe("a reopen of a case whose stored status carries padding", () => {
  it("puts the reservation back off the order instead of stranding it", async () => {
    const { state } = await reopen();

    // On unpatched code the reopen still reports success and this figure stays at 200_00,
    // with the case cleared and the order's status gone: the money is short and nothing
    // names it.
    expect(state.order.refundedMinor).toBe(0);
    expect(state.order.refundStatus).toBeNull();
    expect(state.case.status).toBe("open");
    expect(state.case.refundStatus).toBeNull();
  });

  it("reports the reopen, because the release it owes did happen", async () => {
    redis.__store.set("case-decision:case-1", "decided");
    const { r, next } = await reopen();

    expect(next).not.toHaveBeenCalled();
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ reopened: true, reservationReleased: true }));
    // The reopen no longer clears the marker: it stays for the round it ended, and the next decision
    // is admitted because that marker names a round the case has left.
    expect(redis.__store.get("case-decision:case-1")).toBe("decided");
  });

  it("refuses rather than stranding when the order row is padded too", async () => {
    // The boundary the fix does not cross. With padding on both rows the order-side clear
    // misses the literal, the code re-reads, and the reopen is refused - loud, and no
    // reservation left behind with nothing naming it.
    (global as any).__committed.order.refundStatus = "manual_pending ";

    const { r, state } = await reopen();

    // Refused rather than reopened: the sentence is the CASE_ORDER_MOVED one, which names the
    // status the order actually holds. The channel does not matter to this assertion, the
    // outcome does - no reopen reported, and nothing moved.
    expect(r.json).not.toHaveBeenCalledWith(expect.objectContaining({ reopened: true }));
    expect(r.status).toHaveBeenCalledWith(409);
    expect(state.case.status).toBe("decided");
    expect(state.order.refundedMinor).toBe(200_00);
    expect(state.order.refundStatus).toBe("manual_pending ");
  });
});

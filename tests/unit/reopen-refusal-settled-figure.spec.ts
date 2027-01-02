// The reopen refusal is priced from money that moved, not from the cap the order records.
//
// reopenRefusalOf used to price from refundedMinor less this case's own decision amount.
// refundedMinor carries reservations as well as refunds, so that arithmetic refused on
// money that never left and, worse, subtracted the whole decision amount even when part
// of it had already been paid by hand: a case holding 80.00 with 30.00 settled found
// nothing outside the case, let the reopen through, and the reopen then released the
// 80.00 so the next decision could pay again over the 30.00 that had moved.
//
// One case per shape below. Each is discriminated by a mutation in the commit body.
const { orderCasesAggregateDouble } = require("../helpers/order-cases-double");

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), aggregateRaw: jest.fn(async () => []), update: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: { findFirst: jest.fn(), count: jest.fn(), findMany: jest.fn() },
    // The order's log, for the movement a release appends inside this transaction, and the
    // version move that append makes. The bundle below declares both, so a fixture that loses
    // either is refused at construction rather than at the writer's first line.
    order_events: { create: jest.fn(async (args: any) => args?.data ?? {}), findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
  };
  const prisma: any = {
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findUnique: jest.fn(), findFirst: jest.fn() },
    case_events: { findMany: jest.fn() },
    orders: tx.orders,
    shops: { findUnique: jest.fn() },
    withdrawal_requests: tx.withdrawal_requests,
    // The bundle declares the log for both carriers: the append is a write inside the
    // transaction, and the root carries the model so the double's presence check passes.
    order_events: tx.order_events,
  };
  // Wired through the shared double: the callback is handed the double's tx client, so a
  // write the product code makes on the root client while that transaction is open is
  // recorded and refused instead of landing in the same fake and looking like a write
  // inside the transaction.
  const double = require("../helpers/transaction-double").transactionDouble(prisma, {
    tx,
    models: { ...require("../helpers/transaction-double").MODELS.orderEvents, orders: ["decrement", "increment"] },
  });
  prisma.$transaction = jest.fn(double.$transaction);
  (globalThis as any).__double = double;
  prisma.__tx = tx;
  return { __esModule: true, default: double.root };
});

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write"),
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerInTransaction: jest.fn(async () => {}),
}));

// The real module with only the functions this file decides about stubbed. An enumerated factory
// here is what let `clearDecidedMarker` go missing when the reopen started calling it: the import
// was undefined, the await threw inside the route, and the spec reported the throw as its own.
// The reopen now reaches Redis (it clears the decided marker), so this spec needs a store rather
// than the real client: without one it gets ECONNREFUSED, answers through the route's catch, and
// ioredis holds the process open.
jest.mock("@packages/libs/redis", () => require("../helpers/redis-module-double").redisModuleDouble());
jest.mock("../../apps/order-service/src/utils/case-decision", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/case-decision");
  return { ...actual, decideCase: jest.fn(), settleManualRefund: jest.fn(), setFundsFrozen: jest.fn(async () => {}) };
});

const prisma = require("@packages/libs/prisma").default;
const redis = require("@packages/libs/redis").default;
const ledgerWrite = require("../../apps/order-service/src/utils/seller-ledger-write");
const {
  reopenRefusalOf,
  reopenCase,
} = require("../../apps/order-service/src/controllers/order/cases");

const NOW = new Date("2026-12-09T12:00:00Z");

// Call counts are part of what these cases assert, so nothing carries over between them.
beforeEach(() => {
  jest.clearAllMocks();
  // The shared raw double keeps a version per order for the life of the file, and each case
  // models a fresh row: without this the second case's append computes 1 while the store answers 2.
  require("../helpers/raw-command").resetRawCommandDoubles();
});

const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "decided",
  decidedAt: new Date("2026-12-02T00:00:00Z"),
  refundStatus: "manual_pending",
  decisionAmountMinor: 8000,
  ...over,
});

const orderRow = (over: Record<string, any> = {}) => ({
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  total: 200,
  status: "Paid",
  refundStatus: "manual_pending",
  refundedMinor: 8000,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  ...over,
});

// The wallet's own side of the refusal, held constant and out of the way: an earning row
// for the order that the shop still holds, so neither the unknown-earning nor the
// seller-debt refusal answers instead of the money-out question under test.
const earning = {
  orderId: "order-1",
  entryType: "sale_earning",
  direction: "credit",
  amountMinor: 200_00,
  availableAt: new Date("2026-12-01T00:00:00Z"),
};

// `ledger` is what the platform ledger would answer for this order: the settlement keys it
// holds and whether it holds any refund movement at all. The double evaluates the query
// rather than answering a constant, so a refusal that asks for the wrong key is refused by
// the double instead of being handed a row.
const refusalFor = async (
  order: Record<string, any>,
  orderCase: Record<string, any>,
  ledger: { settledKeys?: string[]; movements?: number; movementCaseIds?: (string | null)[]; keyedCaseIds?: string[] } = {},
) => {
  ledgerWrite.readShopLedger.mockResolvedValue([earning]);
  const settledKeys = ledger.settledKeys ?? [];
  // The movements on the order, as the refusal now reads them: one row per refund or hand
  // settlement, carrying the case it settled under. `movementCaseIds` names them explicitly
  // and takes precedence over `movements`, so a case can say which case a movement belongs
  // to and whether that case stores its own key - the two facts the tightened fallback reads.
  const movementRows = ledger.movementCaseIds
    ? ledger.movementCaseIds.map((caseId) => ({ caseId }))
    : Array.from({ length: ledger.movements ?? 0 }, () => ({ caseId: null }));
  const keyedCaseIds = new Set((ledger.keyedCaseIds ?? []).map(String));
  const client: any = {
    orders: { findUnique: jest.fn(async () => ({ stateVersion: 0, stateProjection: null, lastEventAt: null, ...order })) },
    withdrawal_requests: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: {
      findFirst: jest.fn(async (args: any) => {
        const clauses: any[] = args?.where?.OR ?? [];
        return clauses.some((clause) => settledKeys.includes(String(clause?.idempotencyKey)))
          ? { id: "settlement-row" }
          : null;
      }),
      count: jest.fn(async () => ledger.movements ?? 0),
      findMany: jest.fn(async () => movementRows),
    },
    // The keyed-case read: the double answers from `keyedCaseIds` rather than a constant, so
    // a refusal that asks about the wrong cases is handed nothing.
    // `aggregateRaw` is the read `readOrderCases` makes for this order's cases (row 2458: the
    // column can hold a plain string, so the pipeline asks for both types). It comes from the
    // shared double - a hand-built member missing the method throws from the read instead of
    // answering it, which is a crash, not an assertion diff.
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { aggregateRaw: orderCasesAggregateDouble([orderCase]),
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async (args: any) => {
        const wanted: string[] = (args?.where?.id?.in ?? []).map(String);
        return wanted.filter((id) => keyedCaseIds.has(id)).map((id) => ({ id }));
      }),
    },
  };
  return reopenRefusalOf(client, orderCase, NOW);
};

describe("the reopen refusal is priced from money that moved", () => {
  it("shape 1: a reservation with nothing settled does not refuse", async () => {
    // The shape the removed subtraction existed for. Nothing lets it through by accident:
    // the settled figure is 0 and the status is manual_pending, so neither arm of the
    // refusal fires, and it is the settled figure alone that answers here.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    expect(refusal).toBeNull();
  });

  it("shape 1b: a decision larger than anything settled still does not refuse", async () => {
    // The case holds more than the order records as settled, which is the ordinary state
    // of a fresh hand decision. Nothing has moved, so there is nothing to reverse.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 50000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 50000 }),
    );
    expect(refusal).toBeNull();
  });

  it("shape 2: money settled inside the case's own reservation refuses", async () => {
    // 80.00 held, 30.00 of it already paid by hand. This is the case the change is for:
    // the old arithmetic subtracted the whole 80.00 and found nothing outside the case.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 3000 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 3: another case's live reservation with nothing settled does not refuse", async () => {
    // 30.00 held by this case and 20.00 by another, and nothing has moved. The old
    // arithmetic found the other case's 20.00 "refunded outside this case" and refused.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 50000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 30000 }),
    );
    expect(refusal).toBeNull();
  });

  it("shape 4: a row with no settled-base marker and a partial settled refuses", async () => {
    // A row written before the base column existed. The refusal asks only whether money
    // moved, so the missing marker does not matter here, and no figure is asserted:
    // the number in the detail is internal and the admin's sentence carries none.
    const refusal = await refusalFor(
      orderRow({
        refundedMinor: 20000,
        refundSettledMinor: 10000,
        refundSettledBaseMinor: undefined,
        refundStatus: "manual_pending",
      }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 5: an order the provider marked refunded refuses with nothing recorded", async () => {
    const refusal = await refusalFor(
      orderRow({ refundStatus: "refunded", refundedMinor: 0, refundSettledMinor: 0 }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 6: a fully settled refund refuses", async () => {
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 8000 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("gives the two money-out shapes different sentences: only the figure arm reports an amount", async () => {
    // Both arms refuse with CASE_MONEY_OUT, so the sentence is the only thing that
    // separates them. The figure arm has an amount to report and says so in minor units;
    // the status arm's row records no amount at all, so it must not borrow that sentence -
    // on shape 5 it read "has 0 minor units settled as a refund", which states the
    // opposite of why the row refused. Pinned as a pair so a rewording of either sentence
    // survives and a merge of the two arms does not.
    const figureArm = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 3000 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    const statusArm = await refusalFor(
      orderRow({ refundStatus: "refunded", refundedMinor: 0, refundSettledMinor: 0 }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(figureArm?.code).toBe("CASE_MONEY_OUT");
    expect(statusArm?.code).toBe("CASE_MONEY_OUT");
    expect(String(figureArm?.detail)).toContain("minor units");
    expect(String(statusArm?.detail)).not.toContain("minor units");
  });
});

describe("the reopen route on the two shapes the release depends on", () => {
  const res = () => {
    const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
    return r;
  };

  const arrange = (order: Record<string, any>, orderCase: Record<string, any>) => {
    const row = { ...order };
    prisma.order_cases.findUnique.mockResolvedValue({ ...orderCase });
    prisma.orders.findUnique.mockResolvedValue({ ...order });
    prisma.withdrawal_requests.findMany.mockResolvedValue([]);
    // No settlement under this case's own key, and no refund movement on the order, so the
    // refusal answers from the order-wide figure - which is what these route cases are about.
    prisma.__tx.ledger_entries.findFirst.mockResolvedValue(null);
    prisma.__tx.ledger_entries.count.mockResolvedValue(0);
    prisma.__tx.ledger_entries.findMany.mockResolvedValue([]);
    prisma.__tx.order_cases.findMany.mockResolvedValue([]);
    prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
    prisma.__tx.case_events.create.mockResolvedValue({});
    prisma.__tx.orders.updateMany.mockImplementation(async (args: any) => {
      const data = args?.data ?? {};
      for (const [key, value] of Object.entries(data)) {
        if (value && typeof value === "object" && "decrement" in (value as any)) {
          row[key] = Number(row[key] ?? 0) - Number((value as any).decrement);
        } else {
          row[key] = value;
        }
      }
      return { count: 1 };
    });
    ledgerWrite.readShopLedger.mockResolvedValue([earning]);
    return row;
  };

  it("releases this case's own reservation when nothing has settled", async () => {
    redis.__store.set("case-decision:case-1", "decided");
    const row = arrange(orderRow({ refundedMinor: 8000, refundSettledMinor: 0 }), caseRow());
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);
    expect(r.status).toHaveBeenCalledWith(200);
    // The reopen no longer clears the marker: it stays for the round it ended, and the next decision
    // is admitted because that marker names a round the case has left.
    expect(redis.__store.get("case-decision:case-1")).toBe("decided");
    expect(row.refundedMinor).toBe(0);
  });

  it("releases only this case's amount, leaving another case's hold where it is", async () => {
    const row = arrange(
      orderRow({ refundedMinor: 50000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 30000 }),
    );
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);
    expect(r.status).toHaveBeenCalledWith(200);
    // The other case's 20.00 is untouched, which is what the old refusal was protecting
    // by accident and what a careless removal would have spent.
    expect(row.refundedMinor).toBe(20000);
  });

  it("releases nothing when the refusal fires", async () => {
    const row = arrange(orderRow({ refundedMinor: 8000, refundSettledMinor: 3000 }), caseRow());
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(row.refundedMinor).toBe(8000);
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
  });
});

// The latch this refusal used to have, and the arm that replaced it: `refundSettledMinor`
// only ever rises (order-refund-record.ts, settledMarkerFor, is its one writer and it
// increments), while `refundedMinor` comes back down on the writes that release a
// reservation. Pricing the refusal from that figure refused every later reopen on an order
// that had settled anything in any earlier cycle, including a case whose own money never
// moved. The refusal now asks whether THIS decision's settlement landed, by the key the
// settlement row carries - case and decision generation - and falls back to the order-wide
// figure only for an order with no ledger movement at all, which is the shape rows settled
// before the platform ledger recorded them have.
describe("the settled figure no longer latches: the refusal asks what this decision sent", () => {
  it("shape 7: a settlement under another case does not refuse this one", async () => {
    // 30.00 went back under a different case in an earlier cycle and its reservation has
    // since been released. The order records 0 refunded and 3000 settled; the key this case
    // would settle under is not in the ledger, so the reopen is allowed. This is the row.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
      { settledKeys: ["case-refund-another-case"], movements: 1, movementCaseIds: ["case-9"], keyedCaseIds: ["case-9"] },
    );
    expect(refusal).toBeNull();
  });

  it("shape 7b: this case's own settlement still refuses", async () => {
    // The money the refusal exists for: this decision's settlement is in the ledger under
    // its own key, so a reopen would pay it again.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
      { settledKeys: ["case-refund-case-1"], movements: 1, movementCaseIds: ["case-1"], keyedCaseIds: ["case-1"] },
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 7c: a hand payout is found under the settle key, not only the decision key", async () => {
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
      { settledKeys: ["case-refund-case-1-settled"], movements: 1, movementCaseIds: ["case-1"], keyedCaseIds: ["case-1"] },
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 7d: a case refunded at generation 0 with no stored key is refused after its reopen", async () => {
    // The hole the tightened fallback closes. The case was decided at generation 0 before
    // this commit, so it stores no refund key, and its refund row sits under generation 0.
    // After the reopen the key arm rebuilds generation 1, finds nothing, and the order-wide
    // figure used to be skipped precisely because that generation-0 movement existed - so a
    // reopen was allowed over money that had moved. The movement's case stores no key, so
    // the figure answers it now. Without the count in the refusal this case returns null.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0, reopenedAt: new Date("2026-12-05T00:00:00Z") }),
      { settledKeys: ["case-refund-case-1"], movements: 1, movementCaseIds: ["case-1"], keyedCaseIds: [] },
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
    expect(String(refusal?.detail)).toContain("3000");
  });

  it("shape 7f: a keyed movement under another case still allows a second case on the order", async () => {
    // The other direction, pinned so the tightening cannot become "refuse whenever anything
    // moved": the movement belongs to case-9, which stores its own key, so it is answered by
    // the key arm and the figure is not consulted for this case.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
      { settledKeys: [], movements: 1, movementCaseIds: ["case-9"], keyedCaseIds: ["case-9"] },
    );
    expect(refusal).toBeNull();
  });

  it("shape 7g: a movement whose case row is missing is refused rather than skipped", async () => {
    // A refund row pointing at a case this read cannot find stores no key by definition, so
    // it counts as unattributable. The refusal is the conservative answer.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
      { settledKeys: [], movements: 1, movementCaseIds: ["case-gone"], keyedCaseIds: [] },
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 7e: an order with no ledger movement still refuses on the order-wide figure", async () => {
    // Rows settled before the platform ledger recorded them have no key to look up, so the
    // figure is the only thing that can refuse them and it must keep doing so.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
      { settledKeys: [], movements: 0 },
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
    expect(String(refusal?.detail)).toContain("3000");
  });
});

// The class this file was migrated for, made self-detecting: a file whose transactions
// never reach the double, or whose writes escape it, fails here rather than passing on a
// callback that ran somewhere else. afterAll, not afterEach: a refusal case that answers
// before any transaction is opened is legitimate, a file where none of them reaches the
// double is not.
afterAll(() => {
  const double = (globalThis as any).__double;
  double.assertTransactionRan();
  double.assertNoEscapes();
});

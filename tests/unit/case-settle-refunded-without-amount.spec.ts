// A case whose decision refunded nothing, on an order the provider already refunded.
//
// The panel offers exactly one control on that row - "Close without a hand payout" - because the
// order reads refunded and there is no figure to pay. The route answered `no_amount`, from a gate
// that returned before the transaction that holds the close: `settleManualRefund` asked the case's
// own decision amount first and never reached the arm written for the refunded order. The row sat
// in the refund queue with both of its surfaces naming an action neither could complete.
//
// The gate now decides only whether to refuse, never to close: the close arm still reads the order
// inside the transaction, so a row that moves between the two reads keeps the transaction's answer.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    payment_drifts: { findUnique: jest.fn(async () => null) },
    case_events: { create: jest.fn() },
    order_events: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    ledger_entries: { create: jest.fn(), findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
    ledger_refusals: { create: jest.fn() },
    wallet_locks: { upsert: jest.fn(async () => ({ serial: 1 })) },
    shops: { findUnique: jest.fn(async () => null) },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    orders: { findUnique: jest.fn() },
    payment_drifts: { findUnique: jest.fn() },
    order_items: { findMany: jest.fn() },
    case_events: { create: jest.fn(), findMany: jest.fn() },
    notifications: { create: jest.fn() },
    shops: { findUnique: jest.fn() },
    users: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn(async () => null) },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(async () => null), del: jest.fn(), eval: jest.fn() },
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  releaseDelayDaysForShop: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  completeOrders: jest.fn(),
}));

const prisma = require("@packages/libs/prisma").default;
const { settleManualRefund } = require("../../apps/order-service/src/utils/case-decision");

const db = prisma as any;
const { caseRowsAggregateRaw } = require("./helpers/order-case-rows-double");
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// A decision that refunded nothing: no amount, so no hand payout to record.
const decidedCase = {
  id: "case-1",
  orderId: ORDER_ID,
  userId: "buyer-1",
  status: "decided",
  decidedAt: new Date("2026-12-09T06:00:00.000Z"),
  decisionAmountMinor: 0,
  refundStatus: "manual_pending",
  refundKey: "case-refund-case-1",
  reopenedAt: null,
  autoDecidedAt: null,
};

// Cash, so no provider read: the question here is the order's own status, not what Stripe holds.
const orderRow = {
  id: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 200,
  platformFeeMinor: 0,
  platformFeeRecordedAt: null,
  refundedMinor: 200_00,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  refundStatus: "refunded",
  refundUnattributedAt: null,
  fundsHeldBy: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  needsReconciliationAt: null,
  reconciliationReason: null,
  reconciliationKind: null,
  deliveryStatus: null,
  deliveredAt: null,
  deliveryConfirmedAt: null,
  cashRemittedAt: null,
};

const project = (row: Record<string, any>, select?: Record<string, any>) =>
  select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };

const settle = () => settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

const settlementDebits = () =>
  db.__tx.ledger_entries.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.entryType === "cod_settlement");

beforeEach(() => {
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(db.__tx)));
  db.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  db.orders.findUnique.mockResolvedValue({ ...orderRow });
  db.__tx.orders.findUnique.mockImplementation(async (args: any) => project(orderRow, args?.select));
  db.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  db.__tx.order_cases.update.mockResolvedValue({});
  db.__tx.case_events.create.mockResolvedValue({});
  db.__tx.ledger_entries.create.mockResolvedValue({});
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.__tx.payment_drifts.findUnique.mockResolvedValue(null);
  db.payment_drifts.findUnique.mockResolvedValue(null);
});

describe("a case with nothing to pay on an order the provider already refunded", () => {
  it("closes without a hand payout instead of refusing the only control the panel offers", async () => {
    const result = await settle();

    expect(result).toEqual({ ok: true, closedWithoutPayout: "provider_refund" });
    expect(settlementDebits()).toHaveLength(0);
    const caseWrite = db.__tx.order_cases.update.mock.calls.map((c: any) => c[0].data);
    expect(caseWrite).toHaveLength(1);
    expect(caseWrite[0].refundStatus).toBe("manual_settled");
  });

  it("refuses when the order leaves refunded between the read and the transaction", async () => {
    // The hoist lets this row into the transaction; the close arm inside it is the only thing that
    // may close it. A row that moved in between - the chargeback-reinstated path writes
    // `manual_pending` - must not fall through to the payout below with a zero amount, which would
    // write a cod_settlement row for nothing and close the case as paid by hand.
    db.__tx.orders.findUnique.mockImplementation(async (args: any) =>
      project({ ...orderRow, refundStatus: "manual_pending" }, args?.select),
    );

    const result = await settle();

    expect(result).toMatchObject({ ok: false, code: 409, reason: "no_amount" });
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
  });

  it("still refuses a case with no amount when the order is not refunded either", async () => {
    // The control: nothing to pay and nothing already back is a case with no close available, and
    // the refusal is the honest answer there. Without this the hoist would have widened the gate.
    db.orders.findUnique.mockResolvedValue({ ...orderRow, refundStatus: "manual_pending" });
    db.__tx.orders.findUnique.mockImplementation(async (args: any) =>
      project({ ...orderRow, refundStatus: "manual_pending" }, args?.select),
    );

    const result = await settle();

    expect(result).toMatchObject({ ok: false, code: 409, reason: "no_amount" });
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
  });
});

// The unattributed-refund mark is a fact about the PAYMENT, not about one order on it.
//
// Stripe reports amount_refunded against a charge; the webhook tries to place that money on the
// orders the charge covers and cannot. What it knows at that moment is the charge, the payment
// intent and the two figures. It does not know which order the money belonged to - that is the
// whole point of "unattributed" - and the orders on the payment all carry the same mark today
// because the writer fans out over them.
//
// A case decision must refuse while that mark stands, on the payment, whoever wrote it: pricing a
// decision off a row whose payment has money returned that no row describes pays the buyer money
// the provider may already have sent back. This file pins the payment-level hold, so the guard
// reads the payment row rather than a copy of the fact stamped onto each order.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

// The provider module is required for real below, and it builds its Stripe client at import time.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    payment_drifts: { findUnique: jest.fn(), upsert: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    // The settle appends its `refund_settled` to the ORDER's log too (row 2657), so this transaction
    // answers the writer's reads and the version mover.
    order_events: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    ledger_entries: { create: jest.fn(), findMany: jest.fn(async () => []), findFirst: jest.fn() },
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
    ledger_entries: { findFirst: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));

jest.mock("../../apps/order-service/src/utils/payment-provider", () => {
  // Only the provider lookup is faked. Every other member is the shipped one, so a test cannot
  // pass against a rule the tree no longer has - which is what a hand-written factory did here
  // until a production import (handPayableWithoutRead) landed on a hole in it.
  const actual = jest.requireActual("../../apps/order-service/src/utils/payment-provider");
  return { ...actual, resolveProvider: jest.fn() };
});

jest.mock("../../apps/order-service/src/utils/payment-capture", () => ({
  captureStateAtProvider: jest.fn(async () => "captured"),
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
const PAYMENT_INTENT = "pi_payment_drift_1";

const decidedCase = {
  id: "case-1",
  orderId: ORDER_ID,
  userId: "buyer-1",
  status: "decided",
  decidedAt: new Date("2026-12-09T06:00:00.000Z"),
  decisionAmountMinor: 200_00,
  refundStatus: "manual_pending",
  refundKey: "case-refund-case-1",
  reopenedAt: null,
  autoDecidedAt: null,
};

// A cash decision on a payment: the reservation is on the order, nothing has been paid out, and
// no order carries an unattributed mark. Every field on this row is answerable - which is why the
// old guard, reading the order, pays it.
const cleanRow = {
  id: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Card",
  paymentIntentId: PAYMENT_INTENT,
  total: 500,
  platformFeeMinor: 0,
  platformFeeRecordedAt: null,
  refundedMinor: 200_00,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  refundStatus: "manual_pending",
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

// The drift as the webhook leaves it on the payment: Stripe says 200.00 came back, the orders
// record nothing for it, and no order can say which of them it belonged to.
const driftOnThePayment = {
  id: "drift-1",
  paymentIntentId: PAYMENT_INTENT,
  reason: "unaccounted",
  providerMinor: 200_00,
  recordedMinor: 0,
  stampedAt: new Date("2026-12-09T07:00:00.000Z"),
  clearedAt: null,
  clearedBy: null,
};

const project = (row: Record<string, any>, select?: Record<string, any>) =>
  select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };

const settle = () => settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

const settlementDebits = () =>
  db.__tx.ledger_entries.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.entryType === "cod_settlement");

// The settle route reads the provider before it records a hand payout. The order in these cases is
// a card order, so the read runs; the provider is not what this file is about, so it answers "no
// refund" unless a case says otherwise.
const mockRefundAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/processRefund");
  // Only the provider read is faked; every other member is the shipped one, for the reason the
  // payment-provider mock above gives. A factory listing one member is a hole that opens the day
  // production imports another from this module - and this one already imports `refundAtProvider`
  // on a code path this file drives.
  return { ...actual, refundAtProvider: (...args: any[]) => mockRefundAtProvider(...args) };
});

beforeEach(() => {
  mockRefundAtProvider.mockResolvedValue({ state: "none", refundIds: [] });
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(db.__tx)));
  db.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  db.orders.findUnique.mockResolvedValue({ ...cleanRow });
  db.__tx.orders.findUnique.mockImplementation(async (args: any) => project(cleanRow, args?.select));
  db.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  db.__tx.order_cases.update.mockResolvedValue({});
  db.__tx.case_events.create.mockResolvedValue({});
  db.__tx.ledger_entries.create.mockResolvedValue({});
  db.ledger_entries.findFirst.mockResolvedValue(null);
  // No drift on the payment unless a case says otherwise.
  db.__tx.payment_drifts.findUnique.mockResolvedValue(null);
  db.payment_drifts.findUnique.mockResolvedValue(null);
});

describe("a payment whose refund could not be attributed", () => {
  it("fakes one member of the provider module and keeps the rest, so a new import cannot land on a hole", async () => {
    // The double above replaced the whole module with one member until this case. That is the hole
    // the payment-provider double in this file already fell into once, when production imported a
    // member the hand-written factory did not have: the test passed against a module that could not
    // exist. Spreading is the fix; this is the pin, because a spread can be undone quietly.
    const mocked = require("../../apps/order-service/src/utils/processRefund");
    const real = jest.requireActual("../../apps/order-service/src/utils/processRefund");
    expect(Object.keys(mocked).sort()).toEqual(Object.keys(real).sort());
  });
  it("holds the case decision on the payment's own row, with no mark on any order", async () => {
    // The whole point: the fact lives on the payment, and no order has to be stamped for the hold
    // to work. An order-level guard reads null here and pays.
    db.__tx.payment_drifts.findUnique.mockResolvedValue({ ...driftOnThePayment });

    const result = await settle();

    expect(result.ok).toBe(false);
    expect((result as any).code).toBe(409);
    expect((result as any).reason).toBe("order_refund_unattributed");
    // This order carries no open case, so the sentence may not name one: the route refuses on a
    // payment-level drift, and the exit it names is the provider. The other half of the rule - the
    // sentence that does name the case - is pinned in case-settle-refuses-unattributed, on the same
    // route, from an order that has one.
    expect((result as any).message).toBe(
      "This order's payment has a refund on it that could not be attributed to an order, so the amount still owed cannot be worked out. A refund has been issued and nothing on this order says how much of it belongs here. Nothing was written. Settle it at the payment provider: this order has no open case to clear the mark on."
    );
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
  });

  it("reads the payment inside the transaction, so a drift landing mid-decision still holds it", async () => {
    // The webhook stamps the payment at any moment. A read taken before the transaction opened is
    // a read about a payment that may have changed, and a drift that arrives during the decision
    // must refuse the payout rather than be paid over.
    let reads = 0;
    db.__tx.payment_drifts.findUnique.mockImplementation(async () => {
      reads += 1;
      return reads > 0 ? { ...driftOnThePayment } : null;
    });

    const result = await settle();

    expect(reads).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("order_refund_unattributed");
    expect(settlementDebits()).toHaveLength(0);
  });

  it("pays a payment with no drift and no mark, so the guard holds one situation and not the route", async () => {
    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()).toHaveLength(1);
    expect(settlementDebits()[0].amountMinor).toBe(200_00);
  });

  it("refuses a hand payout when the provider reads back unreadable, and writes nothing", async () => {
    // The shape production actually takes: `refundAtProvider` maps every answer that is not
    // succeeded, inflight or none to `{ state: "unknown" }` itself, so this refusal is reached with
    // a resolved value rather than a throw. This case arranged a rejection only, which exercised the
    // route's own catch and left the common shape - the one a person meets - unproven.
    mockRefundAtProvider.mockResolvedValue({ state: "unknown", refundIds: [] });

    const result = await settle();

    expect(result).toMatchObject({ ok: false, code: 409, reason: "provider_refund_unsettled" });
    // The whole sentence: the instruction is the part a person acts on, and it is what stops the
    // refusal reading as a dead end. A fragment let a rewrite drop it without a red.
    expect(String((result as any).message)).toBe(
      "The payment provider could not be read, so nothing was written: a hand payout here could pay a buyer the provider has already refunded. Check the provider, then try again."
    );
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
  });

  it("refuses the same way when the read throws, because a throw is not a 'no refund'", async () => {
    // The other way to arrive at unreadable: the call itself throws. The route catches it and
    // refuses rather than letting the throw become a payout - and it must land on the same sentence,
    // because to a person waiting the two are one fact.
    mockRefundAtProvider.mockRejectedValue(new Error("provider unreachable"));

    const result = await settle();

    expect(result).toMatchObject({ ok: false, code: 409, reason: "provider_refund_unsettled" });
    expect(String((result as any).message)).toContain("Check the provider, then try again");
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
  });

  it("answers with the provider sentence when a drift and an unreadable provider meet, and never reads the drift", async () => {
    // Two arms could hold this row: the payment-level drift and the provider read. The provider read
    // runs first and refuses, so the drift read inside the transaction is never taken. That order is
    // a decision - the provider answer is read-only, cheap, and the one that can close the row - and
    // it is pinned here so a later reorder has to say so. Every row that gets past the provider read
    // still meets the drift guard.
    db.__tx.payment_drifts.findUnique.mockResolvedValue({ ...driftOnThePayment });
    db.payment_drifts.findUnique.mockResolvedValue({ ...driftOnThePayment });
    mockRefundAtProvider.mockResolvedValue({ state: "unknown", refundIds: [] });

    const result = await settle();

    expect(result).toMatchObject({ ok: false, code: 409, reason: "provider_refund_unsettled" });
    // Neither client is asked: the refusal returns before the transaction opens, and a read hoisted
    // above it on either handle would red here rather than quietly change which sentence wins.
    expect(db.__tx.payment_drifts.findUnique).not.toHaveBeenCalled();
    expect(db.payment_drifts.findUnique).not.toHaveBeenCalled();
  });

  it("pays once the drift has been cleared, because a cleared drift is a person's answer", async () => {
    db.__tx.payment_drifts.findUnique.mockResolvedValue({
      ...driftOnThePayment,
      clearedAt: new Date("2026-12-09T08:00:00.000Z"),
      clearedBy: "admin-1",
    });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()).toHaveLength(1);
  });
});

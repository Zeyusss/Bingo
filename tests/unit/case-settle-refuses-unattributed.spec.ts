// D: the hand-payout route asks nothing about the unattributed mark, and the
// decision path refuses the same row for the same reason.
//
// The sequence, driven here as the row it leaves behind: a cash decision of 200.00
// on a 500.00 order (reservation 200.00, marker 0, base 0, manual_pending), a 200.00
// provider refund that the webhook cannot place on any order so it marks the payment,
// and an admin who clears it - which adds the 200.00 to the committed figure and
// leaves the marker at zero. The row then reads refundedMinor 400.00, marker 0.00,
// still manual_pending, and this route prices the whole decision as owed.
//
// Every step above is correct on its own. What is wrong is that the payout route is
// the one route that prices money without asking whether an unattributed refund is
// outstanding, while the decision path refuses exactly that situation.
//
// This file is a proof and not a pin: on unpatched code the row pays, and the first
// case below fails on the payout it records.

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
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

// The row the clear leaves behind: the 200.00 the provider sent back is on the
// committed figure, the marker still says nothing moved, and the mark is gone
// because the admin cleared it.
const clearedButUnmarked = {
  id: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  total: 500,
  platformFeeMinor: 0,
  platformFeeRecordedAt: null,
  refundedMinor: 400_00,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  refundStatus: "manual_pending",
  refundUnattributedAt: new Date("2026-12-09T07:00:00.000Z"),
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

// The mark as it stands while the webhook has set it and nobody has cleared it yet:
// the same row, with the provider's 200.00 not yet added to the committed figure.
const markedUncleared = {
  ...clearedButUnmarked,
  refundedMinor: 200_00,
};

const project = (row: Record<string, any>, select?: Record<string, any>) =>
  select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };

const readAs = (row: Record<string, any>) => {
  db.__tx.orders.findUnique.mockImplementation(async (args: any) => project(row, args?.select));
};

const settle = () => settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

const settlementDebits = () =>
  db.__tx.ledger_entries.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.entryType === "cod_settlement");

const settlementEvents = () =>
  db.__tx.case_events.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.kind === "refund_settled");

beforeEach(() => {
  jest.clearAllMocks();
  // The release reads the order's holding cases through the both-types reader: no other case
  // on any order unless a case says otherwise.
  db.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(db.__tx)));
  db.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  db.orders.findUnique.mockResolvedValue({ ...clearedButUnmarked });
  readAs(clearedButUnmarked);
  db.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  db.__tx.order_cases.update.mockResolvedValue({});
  db.__tx.case_events.create.mockResolvedValue({});
  db.__tx.ledger_entries.create.mockResolvedValue({});
  db.ledger_entries.findFirst.mockResolvedValue(null);
});

describe("a hand payout on a payment with an unattributed refund", () => {
  it("refuses the payout instead of pricing the decision off a marker that never counted the refund", async () => {
    const result = await settle();

    expect(result.ok).toBe(false);
    expect((result as any).code).toBe(409);
    expect((result as any).reason).toBe("order_refund_unattributed");
    // The sentence is the one the decision path speaks, word for word: one situation, one
    // sentence, whichever route the person arrived on. Which of the two it is comes from the
    // order's own mark, and this row has no open case - the decision closed it, which writes
    // `openCaseId` null - so the sentence names the provider and not a case that is not there.
    expect((result as any).message).toBe(
      "This order's payment has a refund on it that could not be attributed to an order, so the amount still owed cannot be worked out. A refund has been issued and nothing on this order says how much of it belongs here. Nothing was written. Settle it at the payment provider: this order has no open case to clear the mark on."
    );
  });

  it("names the order's case when the order still carries one", async () => {
    // The other half of the same rule, and the arm a fixture without a case cannot reach: an
    // order whose case is still open hears the sentence that names it. Without this, a change
    // that picked the provider sentence everywhere would pass every case in this file.
    db.orders.findUnique.mockResolvedValue({ ...clearedButUnmarked, openCaseId: "case-1" });
    readAs({ ...clearedButUnmarked, openCaseId: "case-1" });

    const result = await settle();

    expect(result.ok).toBe(false);
    expect((result as any).code).toBe(409);
    expect((result as any).message).toBe(
      "This order's payment has a refund on it that could not be attributed to an order, so the amount still owed cannot be worked out. A refund has been issued and nothing on this order says how much of it belongs here. Nothing was written. Clear the unattributed refund on the order's case, which is what ends this state, or settle it at the payment provider."
    );
  });

  it("writes nothing: no settlement debit, no case event, no case update", async () => {
    await settle();

    expect(settlementDebits()).toHaveLength(0);
    expect(settlementEvents()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
  });

  it("refuses before the mark is cleared as well, because the row is the same row", async () => {
    // An admin who has not cleared yet is in the same position: the marker cannot say
    // how much of the payment came back, so the amount owed cannot be worked out.
    db.orders.findUnique.mockResolvedValue({ ...markedUncleared });
    readAs(markedUncleared);

    const result = await settle();

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("order_refund_unattributed");
    expect(settlementDebits()).toHaveLength(0);
  });

  it("still pays a row with no mark, so the guard refuses one situation and not the route", async () => {
    // The negative case. A row with the reservation intact and no mark is exactly what
    // this route is for, and a guard that also refused it would stop the only path a
    // cash decision has to be settled.
    const clean = { ...clearedButUnmarked, refundedMinor: 200_00, refundUnattributedAt: null };
    db.orders.findUnique.mockResolvedValue({ ...clean });
    readAs(clean);

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()).toHaveLength(1);
    expect(settlementDebits()[0].amountMinor).toBe(200_00);
  });

  it("reads the mark inside the transaction, not only before it", async () => {
    // The webhook sets the mark at any moment, so a check made before the transaction
    // opened is a check about a row that may have changed. The projection the
    // transaction reads has to carry the column, or the guard reads undefined and
    // passes - which is the same shape of bug as the mark being ignored entirely.
    const clean = { ...clearedButUnmarked, refundedMinor: 200_00, refundUnattributedAt: null };
    db.orders.findUnique.mockResolvedValue({ ...clean });
    readAs(clean);
    // ... and it arrives between the outer read and the transaction's own.
    db.__tx.orders.findUnique.mockImplementation(async (args: any) => {
      const row = { ...clean, refundUnattributedAt: new Date("2026-12-09T07:30:00.000Z") };
      return project(row, args?.select);
    });

    const result = await settle();

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("order_refund_unattributed");
    expect(settlementDebits()).toHaveLength(0);
  });
});

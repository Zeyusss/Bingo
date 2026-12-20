// Row 2077. The hand-payout gate compared the stored refund status with a strict
// `!== "manual_pending"`, while every other reader of that column in the tree judges it on
// its trimmed form: `moneyMovedByRefundStatus` trims, the decision's own status clear trims
// (:1878), and the reopen's two neighbouring arms trim (cases.ts:1512 and :1538). So the two
// readers that decide whether money moves were the two that did not trim, and a case stored
// as "manual_pending " - a row this tree cannot write, since every writer of
// order_cases.refundStatus is a literal - was refused here as a status the screen does not
// know, for the life of the row.
//
// This file drives the real settleManualRefund against a transaction double, with the only
// difference from the clean payout being one trailing space on the case's stored status. On
// unpatched code the first case fails on the refusal it gets instead of a payout.

import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    // The payment-level drift, read inside the transaction for any row that names a payment
    // intent: a card order reaches it, so a double without it throws rather than answering "no
    // drift". The case that wants a drift stamps its own answer.
    payment_drifts: { findUnique: jest.fn(async () => null) },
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

// The same decided case the ordinary payout settles, with one trailing space on the stored
// status - the only difference this file is about.
const decidedCase = {
  id: "case-1",
  orderId: ORDER_ID,
  userId: "buyer-1",
  status: "decided",
  decidedAt: new Date("2026-12-09T06:00:00.000Z"),
  decisionAmountMinor: 200_00,
  refundStatus: "manual_pending ",
  refundKey: "case-refund-case-1",
  reopenedAt: null,
  autoDecidedAt: null,
};

// The order the reservation was written against: the status is the canonical literal, because
// the padding on this row's case came from outside this tree and the order write it accompanied
// did not carry it.
const orderWithReservation = {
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

const project = (row: Record<string, any>, select?: Record<string, any>) =>
  select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : { ...row };

const readOrderAs = (row: Record<string, any>) => {
  db.__tx.orders.findUnique.mockImplementation(async (args: any) => project(row, args?.select));
};

const settle = () => settleManualRefund({ caseId: "case-1", adminId: "admin-1", reference: "vodafone-1" });

const settlementDebits = () =>
  db.__tx.ledger_entries.create.mock.calls
    .map(([args]: any[]) => args?.data)
    .filter((data: any) => data && data.entryType === "cod_settlement");

const caseWrites = () =>
  db.__tx.order_cases.update.mock.calls.map(([args]: any[]) => args?.data).filter(Boolean);

// The settle route reads the provider before it records a payout, the way the order route does.
// It is mocked here so a case can answer it, and it defaults to "no refund at the provider".
const mockRefundAtProvider = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  refundAtProvider: (...args: any[]) => mockRefundAtProvider(...args),
}));

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  // The release reads the order's holding cases through the both-types reader: no other case
  // on any order unless a case says otherwise.
  db.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(db.__tx)));
  db.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  db.orders.findUnique.mockResolvedValue({ ...orderWithReservation });
  readOrderAs(orderWithReservation);
  db.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  db.__tx.order_cases.update.mockResolvedValue({});
  db.__tx.case_events.create.mockResolvedValue({});
  db.__tx.ledger_entries.create.mockResolvedValue({});
  // `handPayoutRecordedForOrder` reads this handle and counts anything that is not null as a
  // payout, so a bare jest.fn() answering undefined claimed one on every row.
  db.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  mockRefundAtProvider.mockResolvedValue({ state: "none", refundIds: [] });
});

describe("a hand payout on a case whose stored status carries padding", () => {
  it("pays it through the ordinary route instead of refusing it as an unknown status", async () => {
    const result = await settle();

    // On unpatched code this is the unrecognised_case_refund_status refusal, and the row is
    // never paid by any route.
    expect(result).toEqual({ ok: true });
    expect(settlementDebits()).toHaveLength(1);
    expect(settlementDebits()[0].amountMinor).toBe(200_00);
  });

  it("writes the canonical status back, so the row is repaired by being settled", async () => {
    await settle();

    // The settle writes the literal, so a padded row is not left padded after it is paid:
    // the next reader of this case sees the status every other writer produces.
    expect(caseWrites()).toEqual(
      expect.arrayContaining([expect.objectContaining({ refundStatus: "manual_settled" })]),
    );
  });

  it("refuses a case whose last attempt the provider never answered, and says which fact it is", async () => {
    // `unverified` is a value this tree writes when the provider call threw. The gate called it one
    // this screen does not know, which sends an admin looking for a bug instead of deciding the case
    // again, and the refusal has to say there is nothing to settle as paid.
    db.order_cases.findUnique.mockResolvedValue({ ...decidedCase, refundStatus: "unverified" });

    const result = await settle();

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("case_refund_unverified");
    expect((result as any).message).toBe(
      "The last refund attempt could not be confirmed by the provider, so there is nothing here to settle as paid. Reopen the case and decide it again - deciding a decided case changes nothing. Nothing was written.",
    );
    // The sentence a value the system writes must not get, and the claim nobody can make here.
    expect((result as any).message).not.toMatch(/not one this screen knows/i);
    expect((result as any).message).not.toMatch(/failed/i);
    expect(settlementDebits()).toHaveLength(0);
    expect(caseWrites()).toHaveLength(0);
  });

  it("closes a case on the refund the provider already sent, rather than paying it a second time", async () => {
    // A row stored before the reason survived the boundary: manual_pending, no refundError, and
    // nothing on it saying which answer produced it. The provider is the only thing that can settle
    // the question, and it says the order's whole share is back - so a hand payout here pays the
    // buyer twice. The close is the only route out: the charge.refunded door refuses a row a case
    // holds, so a refusal here leaves the case at `manual_pending` with the money already back.
    const legacyOrder = { ...orderWithReservation, paymentIntentId: "pi_legacy", paymentMethod: "Credit Card" };
    db.orders.findUnique.mockResolvedValue({ ...legacyOrder });
    readOrderAs(legacyOrder);
    mockRefundAtProvider.mockResolvedValue({ state: "succeeded", refundIds: ["re_legacy"] });

    const result = await settle();

    expect(result).toEqual({ ok: true, closedWithoutPayout: "provider_refund" });
    expect(settlementDebits()).toHaveLength(0);
    expect(caseWrites()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          refundStatus: "manual_settled",
          refundReference: expect.stringContaining("paid by the payment provider, not by hand"),
        }),
      ]),
    );
    const orderWrite = db.__tx.orders.updateMany.mock.calls
      .map(([args]: any[]) => args)
      .find((args: any) => args?.data?.refundStatus === "refunded");
    expect(orderWrite).toBeDefined();
    expect(orderWrite.data.refundSettledIds).toEqual({ push: ["re_legacy"] });
  });

  it("still settles an old row the provider answers no refund for", async () => {
    // The other side: the read is not a block on the ordinary payout. A card order whose provider
    // says nothing went back settles exactly as it did before the read existed.
    const legacyOrder = { ...orderWithReservation, paymentIntentId: "pi_legacy", paymentMethod: "Credit Card" };
    db.orders.findUnique.mockResolvedValue({ ...legacyOrder });
    readOrderAs(legacyOrder);
    mockRefundAtProvider.mockResolvedValue({ state: "none", refundIds: [] });
    // A card order carries a payment intent, so the transaction asks the drift table whether the
    // payment moved under it. This double had no card order before, so it had no such table.
    (db.__tx as any).payment_drifts = { findUnique: jest.fn(async () => null) };

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()).toHaveLength(1);
  });

  it("still refuses a status it genuinely does not know, padded or not", async () => {
    // The trim must not turn the gate into a pass-through: an unclassified value is still
    // refused for its own reason rather than read as "nothing waiting".
    db.order_cases.findUnique.mockResolvedValue({ ...decidedCase, refundStatus: " awaiting_bank " });

    const result = await settle();

    expect(result.ok).toBe(false);
    expect((result as any).reason).toBe("unrecognised_case_refund_status");
    // The whole sentence, because the gate now prints the status it compared rather than the
    // stored string: nothing in the tree asserted this sentence before, so a reword here would
    // otherwise red nothing. On unpatched code the parentheses carry the padding and this is
    // the assertion that fails.
    expect((result as any).message).toBe(
      "This case's refund status (awaiting_bank) is not one this screen knows, so there is no cash refund it can settle. Nothing was written.",
    );
    expect(settlementDebits()).toHaveLength(0);
  });
});

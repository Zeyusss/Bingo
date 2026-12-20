// What the case's hand-payout route does when the provider has already sent the money back.
//
// The route that records a cash payout for a decided case is the only thing standing between a
// provider refund and a second payment: the refund queue refuses a `manual_pending` row outright
// ("a case owns this refund"), so a row a case holds can only be paid from here. This file drives
// the real `settleManualRefund` and the real provider read behind it - only the Stripe client is
// faked - so the answers a person can meet are pinned against the shipped code:
//
//   already out   the provider lists a settled refund for this order -> close the case on it,
//                                                                       write no payout
//   nothing out   the provider lists nothing                          -> settle, as it does today
//   unreadable    the read fails                                      -> refuse, write nothing
//
// The middle one is the control: without it a route that refused everything would pass the rest.
//
// The first one is a close rather than a refusal because nothing else can perform it. The
// charge.refunded door refuses a row a case holds - the raise returns count 0 and the allocation's
// promotion excludes `manual_pending`, both saying the row's status is the case's to close - so a
// refusal here leaves the case at `manual_pending` with the buyer's money already back, and the
// sentence it refuses with ("close this case on that refund") names a close no route offers.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

// The provider module is required for real below, and it builds its Stripe client at import time.
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_placeholder";

const { resetRawCommandDoubles } = require("../helpers/raw-command");

const mockRefunds = { list: jest.fn(), create: jest.fn() };
jest.mock(
  "stripe",
  () => {
    class StripeMock {
      refunds = mockRefunds;
      paymentIntents = { retrieve: jest.fn() };
    }
    return { __esModule: true, default: StripeMock };
  },
  { virtual: true },
);

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn(), count: jest.fn(async () => 0), aggregateRaw: jest.fn() },
    orders: { update: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
    payment_drifts: { findUnique: jest.fn(), upsert: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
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
const PAYMENT_INTENT = "pi_case_provider_refund_1";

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

// A card order holding a case's reservation: the decision recorded 200.00, nothing has been paid
// out by hand, and the order's own total is the same 200.00 - so a provider refund of the order's
// whole share is the shape where "the money is already back" is unambiguous.
const orderRow = {
  id: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Card",
  paymentIntentId: PAYMENT_INTENT,
  total: 200,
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

// The refund the provider lists for this order, carrying the order id the platform stamps on a
// refund it sends: settled, and the order's whole share.
const providerRefundAlreadyOut = {
  id: "re_already_out",
  amount: 200_00,
  status: "succeeded",
  metadata: { orderId: ORDER_ID },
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
  mockRefunds.list.mockReset();
  mockRefunds.list.mockResolvedValue({ data: [] });
  mockRefunds.create.mockReset();
  db.__tx.order_cases.aggregateRaw.mockImplementation(caseRowsAggregateRaw([]));
  db.$transaction.mockImplementation(async (fn: any) => fn(asTransactionHandle(db.__tx)));
  db.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  db.orders.findUnique.mockResolvedValue({ ...orderRow });
  db.__tx.orders.findUnique.mockImplementation(async (args: any) => project(orderRow, args?.select));
  db.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  db.__tx.order_cases.update.mockResolvedValue({});
  db.__tx.case_events.create.mockResolvedValue({});
  db.__tx.ledger_entries.create.mockResolvedValue({});
  // `handPayoutRecordedForOrder` asks the transaction's ledger for the platform's own debit and
  // reads `!== null`; a bare jest.fn() answers undefined, which that check counts as a payout.
  db.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.__tx.payment_drifts.findUnique.mockResolvedValue(null);
  db.payment_drifts.findUnique.mockResolvedValue(null);
});

describe("a case's hand payout on an order the provider has already refunded", () => {
  it("asks the provider before it writes, and closes the case on the refund already back", async () => {
    mockRefunds.list.mockResolvedValue({ data: [providerRefundAlreadyOut] });

    const result = await settle();

    // The read happened, on this order's payment intent.
    expect(mockRefunds.list).toHaveBeenCalled();
    expect(mockRefunds.list.mock.calls[0][0].payment_intent).toBe(PAYMENT_INTENT);
    // No hand payout was recorded, and the case closed on the provider's refund instead.
    expect(result).toEqual({ ok: true, closedWithoutPayout: "provider_refund" });
    expect(settlementDebits()).toHaveLength(0);
    const caseWrite = db.__tx.order_cases.update.mock.calls.map((c: any) => c[0].data);
    expect(caseWrite).toHaveLength(1);
    expect(caseWrite[0].refundStatus).toBe("manual_settled");
    expect(String(caseWrite[0].refundReference)).toContain("paid by the payment provider, not by hand");
    // The event says which close it was, so a person reading the case months later is not told a
    // hand payout happened.
    const events = db.__tx.case_events.create.mock.calls.map((c: any) => c[0].data);
    expect(events.some((e: any) => e.reasonCode === "provider_refund")).toBe(true);
    // The order carries the money that went back and the status that goes with it: the door
    // refused this row because a case held it, so the case's route writes what the door would
    // have. A settled marker of 0 under a `manual_pending` token is the stale row this avoids.
    const orderWrite = db.__tx.orders.updateMany.mock.calls
      .map((c: any) => c[0])
      .find((w: any) => w.data?.refundStatus === "refunded");
    expect(orderWrite).toBeDefined();
    // An increment, not a figure: the marker adds what moved so a row that already settled part of
    // its money is not restated lower.
    expect(orderWrite.data.refundSettledMinor).toEqual({ increment: 200_00 });
    expect(orderWrite.data.refundedMinor).toBe(200_00);
    expect(orderWrite.data.refundOwedMinor).toBeNull();
    expect(orderWrite.data.refundSettledIds).toEqual({ push: ["re_already_out"] });
  });

  it("writes nothing at all when the order moved between the read and the close", async () => {
    // The order write is guarded on the figure this transaction read. A row that moved under it
    // is not this close's to overwrite, and the throw rolls the whole close back.
    mockRefunds.list.mockResolvedValue({ data: [providerRefundAlreadyOut] });
    db.__tx.orders.updateMany.mockResolvedValue({ count: 0 });

    await expect(settle()).rejects.toThrow(/no longer in the state this close read/);
    expect(settlementDebits()).toHaveLength(0);
  });

  it("settles a row whose provider holds nothing, exactly as it does today", async () => {
    // The control. Without this case the refusal above could be a blanket one.
    mockRefunds.list.mockResolvedValue({ data: [] });

    const result = await settle();

    expect(result).toEqual({ ok: true });
    expect(settlementDebits()).toHaveLength(1);
    expect(settlementDebits()[0].amountMinor).toBe(200_00);
  });

  it("refuses when the provider cannot be read, rather than treating it as nothing held", async () => {
    mockRefunds.list.mockRejectedValue(Object.assign(new Error("stripe 500"), { statusCode: 500 }));

    const result = await settle();

    expect(result).toMatchObject({ ok: false, code: 409, reason: "provider_refund_unsettled" });
    expect(String((result as any).message)).toContain("could not be read");
    expect(settlementDebits()).toHaveLength(0);
    expect(db.__tx.order_cases.update).not.toHaveBeenCalled();
  });
});

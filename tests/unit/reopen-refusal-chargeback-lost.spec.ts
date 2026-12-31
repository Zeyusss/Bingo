// A case the bank closed cannot be reopened into a record of nothing.
//
// The chargeback-lost close writes the case as manual_settled and records the clawback in
// the case's refundReference, and it deliberately writes nothing on the order: no money
// left our hands. The reopen clears the case's refundStatus and decisionAmountMinor, so
// after it the case reads "no refund" and the sentence saying the bank returned the
// payment is left in a column no screen reads. Nothing is gained either: while the order
// carries the loss, both the hand-payout path and the provider path refuse to send money.
//
// The refusal answers on the shape the close produces - a case settled with nothing
// settled on the order, on an order that records a lost chargeback - and not on the
// refundReference's prose, which is a sentence somebody may reword.
const { orderCasesAggregateDouble } = require("../helpers/order-cases-double");

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { findFirst: jest.fn(async () => null), update: jest.fn(), updateMany: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    withdrawal_requests: { findMany: jest.fn() },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn(), findFirst: jest.fn() },
    case_events: { findMany: jest.fn() },
    orders: tx.orders,
    shops: { findUnique: jest.fn() },
    withdrawal_requests: tx.withdrawal_requests,
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write"),
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerInTransaction: jest.fn(async () => {}),
}));

jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

const ledgerWrite = require("../../apps/order-service/src/utils/seller-ledger-write");
const {
  reopenRefusalOf,
  reopenRefusalMessage,
} = require("../../apps/order-service/src/controllers/order/cases");

const NOW = new Date("2026-12-09T12:00:00Z");

beforeEach(() => jest.clearAllMocks());

// The row the chargeback-lost close leaves: the case settled, the order's own refund
// fields untouched, and the bank's loss on the order.
const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "decided",
  decidedAt: new Date("2026-12-02T00:00:00Z"),
  decisionOutcome: "full_refund",
  decisionAmountMinor: 50000,
  refundStatus: "manual_settled",
  refundReference:
    "not paid by hand: the bank returned this payment to the buyer through a chargeback, so the case was closed as settled without a hand payout",
  ...over,
});

const orderRow = (over: Record<string, any> = {}) => ({
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  total: 500,
  status: "Paid",
  refundStatus: null,
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  chargebackLostAt: new Date("2026-12-02T00:00:00Z"),
  chargebackLostMinor: 50000,
  ...over,
});

const earning = {
  orderId: "order-1",
  entryType: "sale_earning",
  direction: "credit",
  amountMinor: 500_00,
  availableAt: new Date("2026-12-01T00:00:00Z"),
};

// The same question when the order row cannot be read at all: the arm reads the loss off
// the order, so an absent row is the case it has to answer without one.
const refusalForMissingOrder = async (orderCase: Record<string, any>) => {
  ledgerWrite.readShopLedger.mockResolvedValue([earning]);
  const client: any = {
    // The reopen guard asks this order's cases for a case stamped with an unrecorded payout
    // (row 2337). No case is stamped here: this file is about the bank-close arm.
    order_cases: { aggregateRaw: orderCasesAggregateDouble([]), findFirst: jest.fn(async () => null) },
    orders: { findUnique: jest.fn(async () => null) },
    withdrawal_requests: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
  };
  return reopenRefusalOf(client, orderCase, NOW);
};

const refusalFor = async (order: Record<string, any>, orderCase: Record<string, any>) => {
  ledgerWrite.readShopLedger.mockResolvedValue([earning]);
  const client: any = {
    // The same read as below, on the arm where the order row exists.
    order_cases: { aggregateRaw: orderCasesAggregateDouble([]), findFirst: jest.fn(async () => null) },
    orders: { findUnique: jest.fn(async () => ({ ...order })) },
    withdrawal_requests: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    // The per-case money arm (#1338) asks two questions of the order's ledger: whether this
    // case's own decision settled under its key, and which platform-side refund and
    // cod_settlement rows belong to which case. Both answer empty here, which is the state a
    // bank close leaves behind - it released the reservation and paid nothing - so the arm
    // does not answer for the row under test.
    ledger_entries: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
  };
  return reopenRefusalOf(client, orderCase, NOW);
};

describe("reopening a case the bank closed", () => {
  it("is refused, so the case keeps the record that the bank returned the money", async () => {
    const refusal = await refusalFor(orderRow(), caseRow());
    expect(refusal).not.toBeNull();
    expect(refusal.code).toBe("CASE_CHARGEBACK_LOST");
    expect(reopenRefusalMessage(refusal)).toBe(
      "This case closed because the bank returned the buyer's payment through a chargeback, and nothing was paid by hand. Reopening it would erase that record and leave the case showing no refund at all. Nothing on this order can be paid out while the loss stands, so it stays closed.",
    );
  });

  it("does not refuse a settled case on an order with no loss recorded", async () => {
    // The control: the same case row on an order that carries no chargeback, so the arm
    // is answering the loss and not the status alone.
    const refusal = await refusalFor(
      orderRow({ chargebackLostAt: null, chargebackLostMinor: null }),
      caseRow(),
    );
    expect(refusal).toBeNull();
  });

  it("leaves a case whose money already went out to the money-out refusal", async () => {
    // A hand payout that went out before the bank clawed the payment back: the case is
    // settled and the loss is on the order, but money did leave, and the sentence for
    // that is the money-out one. The chargeback arm answers only where nothing settled.
    const refusal = await refusalFor(
      orderRow({ refundSettledMinor: 50000 }),
      caseRow(),
    );
    expect(refusal.code).toBe("CASE_MONEY_OUT");
  });

  it("does not read an open dispute as a finalized loss", async () => {
    // A dispute still with the bank is a stamp and no loss recorded, and the hand-payout
    // guard blocks that row with lost: false. The chargeback arm answers only a recorded
    // loss, so "blocked" must not be read as "the bank kept the money": the row is the
    // reconciliation queue's to answer, and this refusal would tell an admin the money is
    // already back when nobody knows that yet.
    const refusal = await refusalFor(
      orderRow({
        chargebackLostAt: null,
        chargebackLostMinor: null,
        needsReconciliationAt: new Date("2026-12-05T00:00:00Z"),
        reconciliationKind: "dispute",
      }),
      caseRow(),
    );
    expect(refusal?.code).not.toBe("CASE_CHARGEBACK_LOST");
  });

  it("keeps its previous answer when the order row cannot be read", async () => {
    // Reading the loss columns off a missing row used to throw, which turned every reopen
    // of a case whose order could not be read into a 500 - a worse answer than the one the
    // arms above gave. The guard takes an object, so an absent row answers "no loss" and
    // the reopen gets exactly the answer it got before this arm existed: the other arms
    // need facts from the order, so with no row none of them refuses, and the reopen
    // proceeds as it did. Pinned as null rather than as a code, because that is the
    // behavior this case exists to keep from changing.
    const refusal = await refusalForMissingOrder(caseRow());
    expect(refusal).toBeNull();
  });

  it("does not refuse a case that was never settled by the bank", async () => {
    // A decision still waiting to be paid by hand on an order that also carries a loss:
    // the chargeback arm must not answer for it, because that case's money has not moved
    // and the money-out arm is the one that owns it.
    const refusal = await refusalFor(
      orderRow(),
      caseRow({ refundStatus: "manual_pending", refundReference: null }),
    );
    expect(refusal).toBeNull();
  });
});

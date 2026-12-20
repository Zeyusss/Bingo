// Row 2337: a hand payout made off the screen writes nothing at all.
//
// The case sweep stamps a decided case whose payout nobody recorded a day after the
// decision (`handPayoutOverdueAt`), and the admin's refund queue shows the mark. Until this
// arm existed the mark was a badge: the row could be left alone while other work on the
// order continued, and a reopen is the one action that can pay the buyer again - it clears
// the decision, moves the generation and lets the next one send a fresh refund under a fresh
// key, over money a person already handed over in cash.
//
// What is tested here is the arm and the sentence it answers with. The declaration route and
// the panel control are the exits that keep the refusal from being a dead end; the route is
// covered in `declare-payout-not-recorded.spec.ts`.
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
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
}));

const ledgerWrite = require("../../apps/order-service/src/utils/seller-ledger-write");
const { reopenRefusalOf, reopenRefusalMessage } = require("../../apps/order-service/src/controllers/order/cases");

const NOW = new Date("2026-12-20T10:00:00Z");
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// A decided case with nothing settled on the order: the arms above this one all answer
// nothing on it, so the only refusal a test can see here is the one under test.
const decidedCase = {
  id: "case-1",
  orderId: ORDER_ID,
  shopId: "shop-1",
  status: "decided",
  decidedAt: new Date("2026-12-18T10:00:00Z"),
  refundStatus: "manual_pending",
  decisionAmountMinor: 300_00,
};

const cleanOrder = {
  id: ORDER_ID,
  shopId: "shop-1",
  status: "delivered",
  total: 500,
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundStatus: null,
};

// The seller's wallet arm answers after the arms above it: an order with no earning row
// refuses with CASE_EARNING_UNKNOWN, which would hide whether this arm fired at all. A
// matured earning is what an ordinary delivered order has.
const earning = {
  orderId: ORDER_ID,
  entryType: "sale_earning",
  direction: "credit",
  amountMinor: 90_00,
  availableAt: new Date(NOW.getTime() - 9 * 24 * 60 * 60 * 1000),
};

beforeEach(() => {
  ledgerWrite.readShopLedger.mockResolvedValue([earning]);
});

const clientWith = (stamped: any) => ({
  order_cases: { findFirst: jest.fn(async () => stamped) },
  orders: { findUnique: jest.fn(async () => ({ ...cleanOrder })) },
  withdrawal_requests: { findMany: jest.fn(async () => []) },
  ledger_entries: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
});

describe("reopening an order that carries a decided payout nobody recorded", () => {
  it("refuses, and names the case that has to be answered first", async () => {
    const client = clientWith({ id: "case-2" });
    const refusal = await reopenRefusalOf(client as any, decidedCase, NOW);

    expect(refusal?.code).toBe("CASE_PAYOUT_UNRECORDED");
    // The sentence names the case, because "some case on this order" is not something an
    // admin can act on without knowing which one.
    expect(refusal?.detail).toContain("case-2");
    // "not fully recorded", not "no payout has been recorded": a part payment leaves the mark set
    // and the old words were false about that row. See the part-paid case below.
    expect(refusal?.detail).toContain("not fully recorded");
  });

  it("refuses a part-paid case on the money that moved, before the mark is read", async () => {
    // The state the mark covers and the copy did not: a settle that paid part of the decision
    // leaves the case `manual_pending`, the remainder owed and the mark standing. What the operator
    // is told in that state is not the mark's sentence at all - the money that moved is refused
    // first, by CASE_MONEY_OUT - which is why the false sentence lived in the queue badge and not
    // here. Driving the refusal rather than reading the write is the point: the write says the mark
    // survived, the refusal says what the operator is told.
    const client = clientWith({ id: "case-3", decisionAmountMinor: 300_00 });
    const partPaidOrder = {
      ...cleanOrder,
      // 100.00 of the 300.00 decision has moved; the rest is owed.
      refundedMinor: 100_00,
      refundSettledMinor: 100_00,
      refundStatus: "manual_pending",
    };
    const partPaidClient = {
      ...client,
      orders: { findUnique: jest.fn(async () => partPaidOrder) },
    };

    const refusal = await reopenRefusalOf(partPaidClient as any, decidedCase, NOW);

    expect(refusal?.code).toBe("CASE_MONEY_OUT");
    const sentence = reopenRefusalMessage(refusal as any);
    expect(sentence).toContain("Money has already gone back on this order");
    // And it does not claim a payout was never recorded, which would be false on this row.
    expect(sentence).not.toContain("no payout has been recorded");
  });

  it("asks for the mark as a set field, not as a value that might be absent", async () => {
    const client = clientWith(null);
    await reopenRefusalOf(client as any, decidedCase, NOW);

    // `not: null` alone matches nothing on Mongo for a field that was never written, so an
    // arm built on it would pass every test here and refuse nobody in production.
    expect(client.order_cases.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          orderId: ORDER_ID,
          handPayoutOverdueAt: { isSet: true, not: null },
        }),
      }),
    );
  });

  it("does not refuse a case nobody has stamped", async () => {
    const refusal = await reopenRefusalOf(clientWith(null) as any, decidedCase, NOW);
    expect(refusal).toBeNull();
  });

  it("answers with a sentence that names both exits, because neither is obvious from a refusal", async () => {
    const sentence = reopenRefusalMessage({ code: "CASE_PAYOUT_UNRECORDED", detail: "" } as any);
    // The exit is the settle control, named as the thing that prices the remainder: "record the
    // payout" was the same exit under a name that stops being true once part of it has been paid.
    expect(sentence).toContain("settle control");
    expect(sentence).toContain("declare that none was recorded");
    // True whether nothing or part of the payout has been recorded.
    expect(sentence).toContain("not fully recorded");
    expect(sentence).not.toContain("no payout has been recorded");
    // And says why the money may already be gone, which is the reason the refusal exists.
    expect(sentence).toContain("pay the buyer a second time");
  });
});

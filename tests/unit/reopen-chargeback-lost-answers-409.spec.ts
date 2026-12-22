// A reopen over a case the bank closed answers 409 with its sentence, not a 500.
//
// `CASE_CHARGEBACK_LOST` has been in the refusal union and in `reopenRefusalMessage` since the
// chargeback close was written, and the arm that produces it has been refusing the reopen since
// then - but the code was missing from the reopen handler's catch list, so the refusal was
// thrown, matched nothing, and left through `next` as a 500. The admin read a server error where
// the sentence says why the case stays closed and that nothing on the order can be paid out.
//
// The arm itself is covered in `reopen-refusal-chargeback-lost.spec.ts`; this file is the route
// answering with it.
const { orderCasesAggregateDouble } = require("../helpers/order-cases-double");

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { aggregateRaw: orderCasesAggregateDouble([]), findFirst: jest.fn(async () => null), updateMany: jest.fn(async () => ({ count: 1 })), findMany: jest.fn(async () => []) },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(async () => []) },
    ledger_entries: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn(), findFirst: jest.fn(async () => null) },
    orders: tx.orders,
    shops: { findUnique: jest.fn() },
    withdrawal_requests: tx.withdrawal_requests,
    ledger_entries: tx.ledger_entries,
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
jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));

const prisma = require("@packages/libs/prisma").default;
const redis = require("@packages/libs/redis").default;
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

// The row the chargeback-lost close leaves: the case settled with the sentence in its
// reference, and the bank's loss recorded on the order.
const closedByBank = {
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
};

const lostOrder = {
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
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.order_cases.findUnique.mockResolvedValue({ ...closedByBank });
  prisma.orders.findUnique.mockResolvedValue({ ...lostOrder });
  prisma.ledger_entries.findFirst.mockResolvedValue(null);
  prisma.ledger_entries.findMany.mockResolvedValue([]);
  prisma.__tx.order_cases.findMany.mockResolvedValue([]);
  prisma.__tx.ledger_entries.findFirst.mockResolvedValue(null);
  prisma.__tx.ledger_entries.findMany.mockResolvedValue([]);
  prisma.__tx.orders.findUnique.mockResolvedValue({ ...lostOrder });
});

it("answers 409 with the sentence, instead of throwing the refusal at next", async () => {
  const response = res();
  const next = jest.fn();
  // A marker the refused reopen must leave where it is: the clear runs only after the status
  // write commits, so a refusal above it cannot take a decision's marker away.
  redis.__store.set("case-decision:case-1", "decided");
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: { note: "new facts" } } as any, response, next);

  expect(next).not.toHaveBeenCalled();
  expect(response.status).toHaveBeenCalledWith(409);
  expect(redis.__store.get("case-decision:case-1")).toBe("decided");
  const message = String(response.json.mock.calls[0][0].message);
  // The sentence a person reads: why it stays closed, and that nothing on the order can be paid.
  expect(message).toContain("chargeback");
  expect(message).toContain("stays closed");
  // And no write landed: the case is where the close left it.
  expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
});

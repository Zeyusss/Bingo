// Row 1302, commit 2. The reopen route refused on three money states and the screen
// only learned them by pressing the button. The admin's case read now carries the
// answer before the click, and the sentence in it has to be the route's own: these
// cases ask the SAME state through both and compare the two sentences, so a copy of
// the wording written into the read would fail the day either side is edited.
// A real ObjectId string: `getCase` refuses an order id the driver could not parse, and a
// fixture id that is not one would be testing the refusal instead of the case.
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    // The reopen guard reads the order's cases through the both-types pipeline now, so the
    // double answers that read: no stamped case on this order, which is what these cases need.
    order_cases: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      aggregateRaw: jest.fn(async () => []),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0), aggregate: jest.fn(async () => ({ _sum: { amountMinor: 0 }, _count: { _all: 0 } })) },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn(), findFirst: jest.fn(),
      aggregateRaw: jest.fn(async () => [{ _id: { $oid: "case-1" } }]) },
    case_events: { findMany: jest.fn() },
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
}));
jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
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
const ledgerWrite = require("../../apps/order-service/src/utils/seller-ledger-write");
const redis = require("@packages/libs/redis").default;
const { getCase, reopenCase } = require("../../apps/order-service/src/controllers/order/cases");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};
const DAY = 24 * 60 * 60 * 1000;
const decidedCase = {
  id: "case-1", orderId: ORDER_ID, userId: "buyer-1", shopId: "shop-1", status: "decided",
  decidedAt: new Date(), refundStatus: null, decisionAmountMinor: null,
};
const baseOrder = { id: ORDER_ID, shopId: "shop-1", status: "paid", refundedMinor: 0, refundStatus: null };
const earning = { orderId: ORDER_ID, entryType: "sale_earning", direction: "credit", amountMinor: 90_00, availableAt: new Date(Date.now() - 9 * DAY) };
const withdrawal = { orderId: null, entryType: "withdrawal_paid", direction: "debit", amountMinor: 90_00, availableAt: null };

/**
 * The case read and the reopen guard both ask `order_cases.findFirst`, and one blunt mock
 * cannot answer both: the guard asks for a case on this order stamped with an unrecorded
 * payout (row 2337), the read asks by order id. These cases are about the other arms, so the
 * guard's question answers "none" and the read keeps the row it was given.
 */
// The guard's own read is the both-types pipeline, and it answers "no stamped case" above; this
// one is the case read, which asks by order id and keeps the row it was given.
const caseReadReturns = (row: any) =>
  prisma.order_cases.findFirst.mockImplementation(async () => row);

const arrange = (order: any, ledger: any[]) => {
  caseReadReturns({ ...decidedCase });
  prisma.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  prisma.case_events.findMany.mockResolvedValue([]);
  prisma.orders.findUnique.mockResolvedValue({ ...order });
  prisma.orders.updateMany.mockResolvedValue({ count: 0 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.case_events.create.mockResolvedValue({});
  prisma.withdrawal_requests.findMany.mockResolvedValue([]);
  ledgerWrite.readShopLedger.mockResolvedValue(ledger);
};
const read = async (user: any) => {
  const r = res();
  await getCase({ params: { orderId: ORDER_ID }, user } as any, r, jest.fn());
  return r.json.mock.calls[0][0];
};
const reopenMessage = async () => {
  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, jest.fn());
  return { status: r.status.mock.calls[0]?.[0], message: r.json.mock.calls[0]?.[0]?.message };
};

beforeEach(() => jest.clearAllMocks());

describe("the admin's case read says what a reopen would be refused for", () => {
  it.each([
    ["CASE_MONEY_OUT", { ...baseOrder, refundedMinor: 50_00, refundSettledMinor: 50_00 }, [earning]],
    ["CASE_EARNING_UNKNOWN", baseOrder, []],
    ["CASE_SELLER_DEBT", baseOrder, [earning, withdrawal]],
  ])("%s: the sentence before the click is the sentence the route refuses with", async (code, order, ledger) => {
    arrange(order, ledger as any[]);
    const body = await read({ id: "admin-1", role: "admin" });
    expect(body.reopen.available).toBe(false);
    expect(body.reopen.refusal.code).toBe(code);

    arrange(order, ledger as any[]);
    // The refusal is thrown above the clear, so the marker a decision left is still there: a
    // refused reopen must not take it away.
    redis.__store.set("case-decision:case-1", "decided");
    const route = await reopenMessage();
    expect(route.status).toBe(409);
    expect(redis.__store.get("case-decision:case-1")).toBe("decided");
    expect(body.reopen.refusal.message).toBe(route.message);
  });

  it("offers reopen when nothing refuses it", async () => {
    arrange(baseOrder, [earning]);
    const body = await read({ id: "admin-1", role: "admin" });
    expect(body.reopen).toEqual({ available: true, refusal: null });
  });

  it("says nothing about reopening to the buyer, and to nobody on an open case", async () => {
    arrange(baseOrder, [earning]);
    expect((await read({ id: "buyer-1", role: "user" })).reopen).toBeNull();
    caseReadReturns({ ...decidedCase, status: "open", decidedAt: null });
    expect((await read({ id: "admin-1", role: "admin" })).reopen).toBeNull();
  });
});

// Row 1300. The hand-refund panel's unprovable sentence reads this field instead of
// restating the reopen rule, so the field has to mean something on the state that
// sentence is shown for: a decided case still waiting to be paid by hand, its decision
// held on the order as the cap, with money settled on the order after the decision.
describe("the reopen answer on a case the hand-refund panel cannot price", () => {
  const pending = {
    ...decidedCase,
    refundStatus: "manual_pending",
    decisionAmountMinor: 300_00,
  };
  const arrangePending = (order: any, ledger: any[]) => {
    arrange(order, ledger);
    caseReadReturns({ ...pending });
    prisma.order_cases.findUnique.mockResolvedValue({ ...pending });
  };
  const heldOrder = {
    ...baseOrder,
    refundStatus: "manual_pending",
    refundedMinor: 300_00,
    refundSettledMinor: 250_00,
    refundSettledBaseMinor: null,
    refundSettledAt: new Date(),
  };

  it("offers reopen when the cap is the case's own reservation and nothing has settled", async () => {
    // The shape the subtraction at 965-968 existed for: a plain manual_pending case whose
    // cap is its own reservation. Nothing has moved, so the reopen is available.
    arrangePending({ ...heldOrder, refundSettledMinor: 0 }, [earning]);
    const body = await read({ id: "admin-1", role: "admin" });
    expect(body.reopen).toEqual({ available: true, refusal: null });
  });

  it("refuses when money settled on the order inside the case's own reservation", async () => {
    // This used to answer available: true, because the refusal subtracted the case's whole
    // decision amount and found nothing outside it. 250.00 of that 300.00 had settled, so a
    // reopen would have released the 300.00 and let the next decision pay again over money
    // that already went back. The settled figure is what decides it now.
    arrangePending(heldOrder, [earning]);
    const body = await read({ id: "admin-1", role: "admin" });
    expect(body.reopen.available).toBe(false);
    expect(body.reopen.refusal.code).toBe("CASE_MONEY_OUT");
  });

  it("answers the route's own refusal when the wallet has no earning row for the order", async () => {
    // Nothing settled, so the money-out question does not answer first and the wallet's
    // missing earning row is what refuses.
    const unsettled = { ...heldOrder, refundSettledMinor: 0 };
    arrangePending(unsettled, []);
    const body = await read({ id: "admin-1", role: "admin" });
    expect(body.reopen.available).toBe(false);
    expect(body.reopen.refusal.code).toBe("CASE_EARNING_UNKNOWN");
    arrangePending(unsettled, []);
    expect(body.reopen.refusal.message).toBe((await reopenMessage()).message);
  });

  it("answers money out, not null, when money went back beyond the case's own reservation", async () => {
    arrangePending({ ...heldOrder, refundStatus: "refunded", refundedMinor: 550_00 }, [earning]);
    const body = await read({ id: "admin-1", role: "admin" });
    expect(body.reopen.available).toBe(false);
    expect(body.reopen.refusal.code).toBe("CASE_MONEY_OUT");
  });
});

// Row 1302, commit 2. The reopen route refused on three money states and the screen
// only learned them by pressing the button. The admin's case read now carries the
// answer before the click, and the sentence in it has to be the route's own: these
// cases ask the SAME state through both and compare the two sentences, so a copy of
// the wording written into the read would fail the day either side is edited.
jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn(), updateMany: jest.fn() },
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
    $transaction: jest.fn(async (fn: any) => fn(tx)),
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
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

const prisma = require("@packages/libs/prisma").default;
const ledgerWrite = require("../../apps/order-service/src/utils/seller-ledger-write");
const { getCase, reopenCase } = require("../../apps/order-service/src/controllers/order/cases");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};
const DAY = 24 * 60 * 60 * 1000;
const decidedCase = {
  id: "case-1", orderId: "order-1", userId: "buyer-1", shopId: "shop-1", status: "decided",
  decidedAt: new Date(), refundStatus: null, decisionAmountMinor: null,
};
const baseOrder = { id: "order-1", shopId: "shop-1", status: "paid", refundedMinor: 0, refundStatus: null };
const earning = { orderId: "order-1", entryType: "sale_earning", direction: "credit", amountMinor: 90_00, availableAt: new Date(Date.now() - 9 * DAY) };
const withdrawal = { orderId: null, entryType: "withdrawal_paid", direction: "debit", amountMinor: 90_00, availableAt: null };

const arrange = (order: any, ledger: any[]) => {
  prisma.order_cases.findFirst.mockResolvedValue({ ...decidedCase });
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
  await getCase({ params: { orderId: "order-1" }, user } as any, r, jest.fn());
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
    ["CASE_MONEY_OUT", { ...baseOrder, refundedMinor: 50_00 }, [earning]],
    ["CASE_EARNING_UNKNOWN", baseOrder, []],
    ["CASE_SELLER_DEBT", baseOrder, [earning, withdrawal]],
  ])("%s: the sentence before the click is the sentence the route refuses with", async (code, order, ledger) => {
    arrange(order, ledger as any[]);
    const body = await read({ id: "admin-1", role: "admin" });
    expect(body.reopen.available).toBe(false);
    expect(body.reopen.refusal.code).toBe(code);

    arrange(order, ledger as any[]);
    const route = await reopenMessage();
    expect(route.status).toBe(409);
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
    prisma.order_cases.findFirst.mockResolvedValue({ ...decidedCase, status: "open", decidedAt: null });
    expect((await read({ id: "admin-1", role: "admin" })).reopen).toBeNull();
  });
});

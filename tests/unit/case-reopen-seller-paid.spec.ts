// Row 1079. A reopen re-freezes the order, and a frozen order's matured earning is
// held out of the seller's available balance again. If the money is still in the
// wallet that hold is legitimate; if it is not, the hold turns the balance negative
// and the refund behind it is paid by the platform for a debt it may never collect.
//
// The question the handler asks is therefore the one the pay path already asks: does
// the shop hold what the re-hold would take back. A shop that has paid out once must
// still be able to reopen a case whose money is sitting in the wallet, which is the
// false refusal a "was there a payout" test would have produced.
jest.mock("@packages/libs/prisma", () => {
  const tx = {
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []), update: jest.fn(), updateMany: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
  };
  const prisma: any = {
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), findUnique: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

// The wallet's reads, replaced: the arithmetic under test is walletBalanceOf's, and it
// is the real one.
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
const redis = require("@packages/libs/redis").default;
const ledgerWrite = require("../../apps/order-service/src/utils/seller-ledger-write");
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");
const { formatEgp } = require("@packages/utils/currency");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const daysAhead = (n: number) => new Date(Date.now() + n * DAY);

// A card case decided with no refund: nothing refunded on the order and no
// reservation to release, so the only question left is the seller's.
const decidedCase = {
  id: "case-1",
  orderId: "order-1",
  status: "decided",
  decidedAt: new Date(),
  refundStatus: null,
  decisionAmountMinor: null,
  reopenedAt: null,
};
const order = { id: "order-1", shopId: "shop-1", refundedMinor: 0, refundStatus: null };

const earning = (orderId: string, amountMinor: number, availableAt: Date) => ({
  orderId,
  entryType: "sale_earning",
  direction: "credit",
  amountMinor,
  availableAt,
});
const withdrawal = (amountMinor: number) => ({
  orderId: null,
  entryType: "withdrawal_paid",
  direction: "debit",
  amountMinor,
  availableAt: null,
});

const run = async () => {
  const r = res();
  await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);
  return r;
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.order_cases.findUnique.mockResolvedValue({ ...decidedCase });
  prisma.__tx.orders.findUnique.mockImplementation(async (arg: any) =>
    arg?.select?.refundStatus ? { refundStatus: null } : { ...order },
  );
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 0 });
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
  prisma.__tx.case_events.create.mockResolvedValue({});
  prisma.__tx.withdrawal_requests.findMany.mockResolvedValue([]);
  ledgerWrite.readShopLedger.mockResolvedValue([]);
});

describe("reopening a case when the seller's money may already be gone", () => {
  it("reopens when the wallet still holds what the re-hold would take back", async () => {
    redis.__store.set("case-decision:case-1", "decided");
    // This order's earning matured, the shop has also been paid out once, and another
    // order's money is still there to cover it: the re-hold takes back what the seller
    // holds, so no debt arises and the reopen must go ahead.
    ledgerWrite.readShopLedger.mockResolvedValue([
      earning("order-1", 90_00, daysAgo(9)),
      earning("order-2", 500_00, daysAgo(4)),
      withdrawal(500_00),
    ]);

    const r = await run();

    expect(r.status).toHaveBeenCalledWith(200);
    // The reopen no longer clears the marker: it stays for the round it ended, and the next decision
    // is admitted because that marker names a round the case has left.
    expect(redis.__store.get("case-decision:case-1")).toBe("decided");
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: true });
  });

  it("refuses when the re-hold would take back money the shop does not hold, and names the shortfall", async () => {
    // Withdrawn: the matured earning is gone, so freezing the order again would put the
    // seller's available balance at -90.00 and the refund behind it would be the
    // platform's to pay.
    ledgerWrite.readShopLedger.mockResolvedValue([earning("order-1", 90_00, daysAgo(9)), withdrawal(90_00)]);

    const r = await run();

    expect(r.status).toHaveBeenCalledWith(409);
    const message = r.json.mock.calls[0][0].message;
    // The whole sentence, not a substring of it: "90.00" is inside "900.00", so a
    // ten-times-the-real figure read as a pass when only the phrase was pinned.
    expect(message).toBe(
      `The seller's wallet holds ${formatEgp(0)} of the ${formatEgp(90)} this order's earning would take back if it were held again, short by ${formatEgp(90)}. Reopening would put the wallet into debt for money the seller no longer holds, so the case was not reopened and nothing was changed.`,
    );
    // Nothing of the reopen stands.
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(0);
    expect(r.json.mock.calls[0][0]).not.toHaveProperty("reopened");
  });

  it("does not refuse on a debit earning, which is money the order never had", async () => {
    // A debit sale_earning is the shape row 1053's writer produces when the fee share
    // comes out negative. Read without its direction it looks like a credit, and the
    // reopen would be refused for money this order never held - a false debt, and the
    // exact blindness heldMinorForShop had. Signed, it nets to nothing to take back.
    ledgerWrite.readShopLedger.mockResolvedValue([
      { orderId: "order-1", entryType: "sale_earning", direction: "debit", amountMinor: 90_00, availableAt: daysAgo(9) },
    ]);

    const r = await run();

    // Named before the status, so the failure says which refusal was ruled out: an
    // earning-unknown answer carries a message, and a reopen carries none. If
    // hasEarning ever grows a direction filter, this is the assertion that reds, in the
    // words of the sentence the order would have been refused with.
    expect(r.json.mock.calls[0][0] ?? {}).not.toHaveProperty("message");
    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: true });
  });

  it("refuses on a legacy credit row that carries no direction at all", async () => {
    // Rows written before the direction column existed carry none, and before it existed
    // every row was a credit. Read as "anything not credit is a debit", a legacy credit
    // nets the take-back to zero and the reopen goes through with money to take back -
    // the unsafe direction. The default is therefore credit, here and in walletBalanceOf.
    ledgerWrite.readShopLedger.mockResolvedValue([
      { orderId: "order-1", entryType: "sale_earning", amountMinor: 90_00, availableAt: daysAgo(9) },
      withdrawal(90_00),
    ]);

    const r = await run();

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toBe(
      `The seller's wallet holds ${formatEgp(0)} of the ${formatEgp(90)} this order's earning would take back if it were held again, short by ${formatEgp(90)}. Reopening would put the wallet into debt for money the seller no longer holds, so the case was not reopened and nothing was changed.`,
    );
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
  });

  it("refuses when the wallet holds no earning row for the order", async () => {
    // Not zero: unknown. Nothing can say what a re-hold would take, and case-release
    // refuses the same state as earning_unknown rather than writing a zero.
    const r = await run();

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toContain("could not be found");
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
  });

  it("does not count a credit that has not matured yet", async () => {
    // Money the platform has not handed over cannot be taken back, so a future-dated
    // earning is not part of what the re-hold would take - the same rule heldMinorForShop
    // follows once the row is frozen.
    ledgerWrite.readShopLedger.mockResolvedValue([earning("order-1", 90_00, daysAhead(3)), withdrawal(90_00)]);

    const r = await run();

    expect(r.status).toHaveBeenCalledWith(200);
  });
});

// Reopening a decided case says its payout is not happening, so the amount the
// decision held against the order has to come back off. When it cannot, that is
// money the order still counts as refunded for nothing, and it is recorded.
// The reopen asks the wallet whether re-holding the order would take back money the
// shop no longer holds. These scenarios are about the case row, so the wallet answers
// "nothing held, nothing to take back".
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
}));

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { findMany: jest.fn(async () => []), update: jest.fn(), updateMany: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    // The seller-side guard reads the ledger and the shop's payouts; nothing
    // released and nothing paid in this scenario.
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
    withdrawal_requests: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  };
  const prisma: any = {
    order_cases: { findUnique: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));

jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

const prisma = require("@packages/libs/prisma").default;
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

const decidedCashCase = {
  id: "case-1",
  orderId: "order-1",
  status: "decided",
  decidedAt: new Date(),
  refundStatus: "manual_pending",
  decisionAmountMinor: 30_00,
  reopenedAt: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.order_cases.findUnique.mockResolvedValue({ ...decidedCashCase });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: "manual_pending" });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  // The case write is guarded: it lands only if the row is still the one read.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
});

describe("reopening a cash case", () => {
  it("takes the reservation back off the order", async () => {
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      // Row 2035: the release is a compare-and-set on the state the reservation sits in.
      where: {
        id: "order-1",
        refundedMinor: 30_00,
        refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] },
      },
      data: expect.objectContaining({ refundedMinor: { decrement: 30_00 } }),
    });
    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: true });
    // The reopen writes only the row the admin read: its status and the decidedAt
    // it carried. A decision landing in the window changes both, so a loosened
    // matcher here would let an unguarded write through unnoticed.
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: { id: "case-1", status: "decided", decidedAt: decidedCashCase.decidedAt },
      data: expect.objectContaining({ status: "open", decidedAt: null }),
    });
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "reservation_release_skipped" }),
    });
  });

  it("does not reset the case when the order's refund moved out from under it", async () => {
    // The order write is guarded on manual_pending, and the guard can miss: the
    // webhook flips an unattributed refund to "manual", or a person settles it
    // by hand. Resetting the case anyway dropped its manual_pending while the
    // order kept a refund-queue row owing the whole total with no case behind it,
    // and a new decision on the reopened case could pay that total again. The
    // count is read, and a miss rolls the reopen back.
    prisma.__tx.orders.updateMany.mockImplementation(async (arg: any) =>
      arg?.data && "refundStatus" in arg.data ? { count: 0 } : { count: 1 },
    );
    // Both fields on every read: the release reads the figure and the status together now,
    // and the status is what the clear below misses on.
    prisma.__tx.orders.findUnique.mockImplementation(async () => ({
      refundedMinor: 30_00,
      refundStatus: "manual",
    }));

    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toContain("no longer the one this case is holding");
    expect(r.json.mock.calls[0][0].message).toContain("manual");
    // Nothing of the reopen stands: no reopened event, and the response is a
    // refusal rather than a reopened case with a queue row nobody can clear.
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(0);
    expect(r.json.mock.calls[0][0]).not.toHaveProperty("reopened");
  });

  it("still reopens when the order carries no refund at all", async () => {
    // A decision that refunded nothing never put a refund on the order, so the
    // queue clear has nothing to match. That miss is not the dangerous one: the
    // reopen proceeds and leaves the order alone.
    prisma.order_cases.findUnique.mockResolvedValue({ ...decidedCashCase, refundStatus: null, decisionAmountMinor: null });
    prisma.__tx.orders.updateMany.mockImplementation(async (arg: any) =>
      arg?.data && "refundStatus" in arg.data ? { count: 0 } : { count: 1 },
    );
    prisma.__tx.orders.findUnique.mockImplementation(async (arg: any) =>
      arg?.select?.refundStatus ? { refundStatus: null } : { refundedMinor: 0 },
    );

    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: true });
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(1);
  });

  it("does not reopen when the reservation cannot be released", async () => {
    // The hold is not there to take back - a settlement recorded elsewhere, or a
    // release that already ran. Reopening anyway would clear the case's refundStatus
    // while the order still counted the amount, and the next reopen of that case
    // would be refused for money that never left, with no route able to take the
    // hold off. So the reopen fails closed and says what stopped it.
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0 });
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    const reservationWrites = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => "refundedMinor" in (arg?.data ?? {})
    );
    expect(reservationWrites).toHaveLength(0);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toContain("could not be released");
    // Nothing of the reopen stands: no reopened event, and no case write.
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(0);
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
  });
});

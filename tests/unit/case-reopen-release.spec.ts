// Reopening a decided case says its payout is not happening, so the amount the
// decision held against the order has to come back off. When it cannot, that is
// money the order still counts as refunded for nothing, and it is recorded.
jest.mock("@packages/libs/prisma", () => {
  const tx = {
    order_cases: { update: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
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
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00 });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
});

describe("reopening a cash case", () => {
  it("takes the reservation back off the order", async () => {
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(prisma.__tx.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "order-1", refundedMinor: 30_00 },
      data: expect.objectContaining({ refundedMinor: { decrement: 30_00 } }),
    });
    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: true });
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "reservation_release_skipped" }),
    });
  });

  it("records the skipped release when the order no longer holds the amount", async () => {
    // The hold is gone - a settlement recorded elsewhere, or a release that already
    // ran. Reopening still has to happen, but the amount stays counted against the
    // order, so the case says so instead of leaving it in a boolean.
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0 });
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    // No write here releases the reservation; the one updateMany is the queue
    // clear for the hand refund the reopened case no longer owes.
    const reservationWrites = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => "refundedMinor" in (arg?.data ?? {})
    );
    expect(reservationWrites).toHaveLength(0);
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: false });
    expect(prisma.__tx.case_events.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "reservation_release_skipped", amountMinor: 30_00 }),
    });
  });
});

// Cancelling an order hands the buyer's coupon use back for the rows this call
// deleted, and when the refund then fails the undo restores exactly those rows.
// The undo walks the released list, so a row pushed into it that this cancel did
// not delete is a row the undo puts back on its own: a redemption row re-created
// for a use this cancel never took away.
//
// What this case pins: the undo is handed one row when two were read and one was
// deleted. With one coupon per order, the undo's own (orderId, userId, couponId)
// read would skip a second name for the same coupon, so the harm a stale name
// does is not a second row here - it is the undo being asked to restore a row
// this call never removed, which is what this case counts, and the "already
// there" warning that walk logs. The fake's findFirst answers from the rows the
// undo has inserted, not by ownership, so it cannot make a second walk look
// harmless.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));

const tx = {
  // The row these fixtures hand the read carries no stateVersion, and this suite appends twice in
    // one case (the cancel, then the undo), so the write has to answer the number the read implies
    // on both: 1, the answer for a row with no version.
    $runCommandRaw: require("../helpers/raw-command").versionlessRawCommandDouble(),
  order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
  orders: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
  products: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  coupon_redemptions: {
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn().mockResolvedValue(null),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    create: jest.fn().mockResolvedValue({}),
  },
  discount_codes: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn() },
  coupon_user_usage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },

  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },};
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
    order_events: {
    // The cancel route now reads the order's log (order-cancel-refund-on-record.ts). These fixtures
    // carry no events, so an empty log is the answer a real empty log gives.
    findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
    order_items: { findMany: jest.fn() },
    shops: { findUnique: jest.fn().mockResolvedValue({ sellerId: "seller-1", name: "shop" }) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },

    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },},
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__logger = logger;
  return { createLogger: () => logger };
});
const processRefund = jest.fn();
const refundAlreadyIssued = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: (...a: any[]) => refundAlreadyIssued(...a),
  refundStateAtProvider: jest.fn().mockResolvedValue("none"),
}));

import prisma from "@packages/libs/prisma";

import { cancelOrder } from "../../apps/order-service/src/controllers/order";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


const db = prisma as any;
const logger = (globalThis as any).__logger;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// The rows the undo has written, so its read answers from the table it is
// writing rather than from a fixed answer.
let redemptionsInTheUndo: Map<string, any>;

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  redemptionsInTheUndo = new Map();
  // The guard reads by the derived key now, so the arms it passes are where the coupon
  // id is found; the map is still what the answer comes from.
  tx.coupon_redemptions.findFirst.mockImplementation((args: any) => {
    const where = args?.where ?? {};
    const couponId = where.couponId ?? where.OR?.find((arm: any) => arm.couponId)?.couponId;
    return Promise.resolve(redemptionsInTheUndo.get(couponId) ?? null);
  });
  tx.coupon_redemptions.create.mockImplementation((args: any) => {
    redemptionsInTheUndo.set(args?.data?.couponId, args.data);
    return Promise.resolve(args.data);
  });
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  tx.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  tx.discount_codes.findUnique.mockResolvedValue({ usedCount: 5, maxUses: 100 });
  tx.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
});

describe("the undo restores only the redemption rows this cancel deleted", () => {
  it("hands the undo one row when one of the two rows it read was already gone", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: oid,
      userId: "user-1",
      isDeleted: false,
      total: 100,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      couponCode: "SAVE10",
    });
    tx.coupon_redemptions.findMany.mockResolvedValue([
      { id: "redemption-1", couponId: "code-1", createdAt: new Date("2026-01-01") },
      { id: "redemption-2", couponId: "code-1", createdAt: new Date("2026-01-01") },
    ]);
    // A second writer deletes redemption-2 between this call's read and its
    // delete, so this cancel removes one row of the two it read.
    tx.coupon_redemptions.deleteMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    // The refund fails and the provider says nothing was issued, so the
    // cancellation is undone and the undo walks what the cancel released.
    processRefund.mockRejectedValue(new Error("provider down"));
    refundAlreadyIssued.mockResolvedValue("not-issued");

    const res = makeRes();
    await cancelOrder({ params: { orderId: oid }, user: { id: "user-1" } } as any, res, jest.fn());

    // The undo was handed one row: the one this cancel deleted.
    expect(tx.coupon_redemptions.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.coupon_redemptions.create).toHaveBeenCalledTimes(1);
    // The row goes back as itself: its own id, and the key it carried - none,
    // because it was written before dedupeKey existed. Computing a key here
    // would give a legacy duplicate the same key as its sibling, which the
    // partial unique index refuses and a transaction cannot recover from.
    expect(tx.coupon_redemptions.create).toHaveBeenCalledWith({
      data: {
        id: "redemption-1",
        couponId: "code-1",
        userId: "user-1",
        orderId: oid,
        createdAt: new Date("2026-01-01"),
      },
    });
    // A second name in the released list would be walked and skipped with this
    // warning, which is the undo reporting it was asked for a row it did not
    // restore. It must not be logged, because the cancel never released one.
    const warnings = logger.warning.mock.calls.map((c: any[]) => String(c[0]));
    expect(warnings.filter((w: string) => w.includes("was already there"))).toHaveLength(0);
  });
});

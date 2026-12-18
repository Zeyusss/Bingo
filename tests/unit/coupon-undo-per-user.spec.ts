// The undo of a cancellation puts the buyer's redemption row back. That row is
// what the per-user limit counts, so with it in place the same buyer cannot
// spend the same code again on the order that was just restored. This runs the
// real cancelOrder and the real resolveCouponFromDb to show the before and
// after, without modelling anything the driver does not do.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));

const rows: { couponId: string; userId: string; orderId: string; createdAt: Date }[] = [];

const tx = {
  // The cancel claim asks the order's decided cases and the ledger whether one still stands
  // against the money moving (order-cancel-decision.ts); nothing is decided in these cases.
  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []) },
  ledger_entries: { findFirst: jest.fn(async () => null) },
  // The row these fixtures hand the read carries no stateVersion, and this suite appends twice in
    // one case (the cancel, then the undo), so the write has to answer the number the read implies
    // on both: 1, the answer for a row with no version.
    $runCommandRaw: require("../helpers/raw-command").versionlessRawCommandDouble(),
  order_events: {
        // The writer reads the log's highest seq before it appends (a row whose version
        // is behind its log heals rather than reusing a number); an empty log answers 0.
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
  orders: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  products: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  coupon_redemptions: {
    findMany: jest.fn(),
    // Answers from the same rows the rest of this fake reads and writes, so the
    // undo's "is the row already there?" question is answered by the store
    // rather than by a stub agreeing with the code.
    findFirst: jest.fn(async (args: any) =>
      rows.find(
        (row) =>
          row.couponId === args.where.couponId &&
          row.userId === args.where.userId &&
          row.orderId === args.where.orderId,
      ) ?? null,
    ),
    deleteMany: jest.fn(),
    create: jest.fn(async (args: any) => {
      rows.push({ ...args.data });
      return {};
    }),
    // The take-back reads the rows that justify a use: this answers from the same
    // store the create above writes, so it sees the row the undo just put back.
    count: jest.fn(async () => rows.length),
  },
  coupon_claims: { count: jest.fn().mockResolvedValue(0) },
  coupon_user_usage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  discount_codes: {
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  },
};
const coupon = {
  id: "code-1",
  discountCode: "SAVE10",
  usedCount: 4,
  maxUses: null,
  perUserLimit: 1,
  expiresAt: null,
  sellerId: "seller-1",
  discountType: "percentage",
  discountValue: 10,
};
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
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    ledger_entries: { findFirst: jest.fn(async () => null) },
    shops: {
      findUnique: jest.fn().mockResolvedValue({ sellerId: "seller-1", name: "shop" }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
    discount_codes: { findUnique: jest.fn(async () => coupon) },
    coupon_redemptions: {
      count: jest.fn(async (args: any) =>
        rows.filter(
          (row) => row.couponId === args.where.couponId && row.userId === args.where.userId,
        ).length,
      ),
    },
    // A use is held by a redemption row or a claim row. This fixture has no
    // checkout in flight, so the claim half is empty and the redemption row the
    // undo puts back is the whole answer.
    coupon_claims: {
      count: jest.fn().mockResolvedValue(0),
      // Nothing expired to hand back: the cart step sweeps only when a refusal is
      // about to be given.
      findMany: jest.fn().mockResolvedValue([]),
    },
  },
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
}));

import prisma from "@packages/libs/prisma";

import { cancelOrder } from "../../apps/order-service/src/controllers/order";
import { resolveCouponFromDb } from "../../apps/order-service/src/utils/resolve-coupon";

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  rows.length = 0;
  db.orders.findUnique.mockResolvedValue({
    id: oid,
    userId: "user-1",
    isDeleted: false,
    total: 100,
    status: "Paid",
    paymentMethod: "Credit Card",
    paymentIntentId: null,
    deliveryStatus: null,
    couponCode: "SAVE10",
  });
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 1 }]);
  // The cancel gives the use back and the undo's compare-and-set loses to a use
  // that landed meanwhile, which is one of the paths that used to skip the row.
  tx.discount_codes.updateMany
    .mockResolvedValueOnce({ count: 1 })
    .mockResolvedValue({ count: 0 });
  tx.discount_codes.findUnique.mockResolvedValue({ usedCount: 4, maxUses: null });
  tx.coupon_redemptions.findMany.mockResolvedValue([
    { couponId: "code-1", createdAt: new Date("2026-01-01") },
  ]);
  tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
  processRefund.mockRejectedValue(new Error("provider down"));
  refundAlreadyIssued.mockResolvedValue("not-issued");
});

it("closes the per-user reuse with the row the undo puts back", async () => {
  // Before the undo the buyer's row is gone, so the per-user check passes and
  // the code only stops later, at the cart.
  await expect(resolveCouponFromDb("SAVE10", [], "user-1")).rejects.toThrow(
    /No eligible product/i,
  );

  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await cancelOrder({ params: { orderId: oid }, user: { id: "user-1" } } as any, res, jest.fn());

  expect(tx.coupon_redemptions.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ couponId: "code-1", userId: "user-1", orderId: oid }),
  });
  // The row is back, so the allowance holds the use again: the next claim reads
  // the allowance, not the rows.
  // Asserted as "the increment landed on this buyer's row" rather than as an exact
  // object: the take-back carries a ceiling now, and a literal here would go red on
  // any future guard while the increment still landed. The ceiling has its own case.
  const tookBack = tx.coupon_user_usage.updateMany.mock.calls.filter(
    (call: any[]) => call[0]?.data?.count?.increment === 1,
  );
  expect(tookBack).toHaveLength(1);
  expect(tookBack[0][0].where).toMatchObject({ couponId: "code-1", userId: "user-1" });
  // With the row back, the per-user limit sees the use and refuses this buyer
  // on the order that was just restored.
  await expect(resolveCouponFromDb("SAVE10", [], "user-1")).rejects.toThrow(
    /already used this coupon/i,
  );
});

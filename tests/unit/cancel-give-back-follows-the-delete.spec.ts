// Cancelling an order deletes its redemption rows and gives the buyer's coupon
// use back. The give-back has to follow the rows this call deleted, not the rows
// it read: a redemption row can be removed by another writer between the read
// and the delete, and the allowance is the number the buyer's next checkout
// reads. This is the same invariant as the dispute path, pinned here because
// cancelling is the path that runs most often.
//
// What this spec does not claim: that a row pushed into the undo's released
// list without being deleted becomes a duplicate row. The undo re-reads
// coupon_redemptions by (orderId, userId, couponId) and skips the insert, the
// counter and the allowance when the row is there, so a stale name cannot
// duplicate one. The harm pinned here is the allowance drifting looser.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));

const tx = {
  $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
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
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => processRefund(...a),
  refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
  refundStateAtProvider: jest.fn().mockResolvedValue("none"),
}));

import prisma from "@packages/libs/prisma";

import { cancelOrder } from "../../apps/order-service/src/controllers/order";
import { guardSharedDouble } from "../helpers/shared-double-guard";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const run = async (order: any) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  await cancelOrder({ params: { orderId: oid }, user: { id: "user-1" } } as any, res, jest.fn());
  return { res };
};
beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 2 }]);
  tx.orders.updateMany.mockResolvedValue({ count: 1 });
  tx.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  tx.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  processRefund.mockResolvedValue({ refunded: false, message: "ok" });
  // Both cases arm the redemption read and the delete, and neither put them back: the delete even
  // carries a once-queue, which clearAllMocks leaves alone. The guard named both on the case that
  // followed the case that armed them, so they are reset here instead of watched.
  tx.coupon_redemptions.findMany.mockReset();
  tx.coupon_redemptions.findMany.mockResolvedValue([]);
  tx.coupon_redemptions.deleteMany.mockReset();
  tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 0 });
});

guardSharedDouble("cancel-give-back tx", tx as any, [
  "order_events.findMany",
  "order_events.findUnique",
  "order_events.create",
  "orders.findUnique",
  "products.update",
  "products.updateMany",
  "coupon_redemptions.findFirst",
  "coupon_redemptions.create",
  "discount_codes.findUnique",
  "order_cases.aggregateRaw",
  "order_cases.findMany",
  "ledger_entries.findFirst",
]);


// Two shared doubles here, both created once and neither re-created per case: the module mock's
// client and `tx`, the handle the mock's `$transaction` hands the code under test. The members the
// beforeEach re-installs (order_items.findMany, tx.orders.updateMany, tx.discount_codes.updateMany,
// tx.coupon_user_usage.updateMany) and the two the reset above puts back are not watched, because a
// member put back every case cannot leak. db.orders.findUnique is not watched either: run() installs
// a fresh answer on it for every case.
guardSharedDouble("cancel-give-back client", prisma as any, [
  "$transaction",
  "order_events.findMany",
  "order_events.findUnique",
  "order_events.create",
  "orders.update",
  "shops.findUnique",
  "users.findFirst",
  "notifications.create",
  "order_cases.aggregateRaw",
  "order_cases.findMany",
  "ledger_entries.findFirst",
]);


describe("cancelOrder gives the coupon use back for the rows it deleted", () => {
  it("hands back one use when one of the two rows it read is gone by the time it deletes", async () => {
    tx.coupon_redemptions.findMany.mockResolvedValue([
      { id: "redemption-1", couponId: "code-1", createdAt: new Date("2026-01-01") },
      { id: "redemption-2", couponId: "code-1", createdAt: new Date("2026-01-01") },
    ]);
    // This fake models a second writer deleting redemption-2 between this
    // call's read and its delete. Both ids and the row are what the schema
    // holds; nothing here invents a field. The first delete removes a row and
    // the second finds it gone - the race is the subject of the test, so
    // modelling it in the fake is the point rather than a convenience.
    tx.coupon_redemptions.deleteMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await run({
      id: oid,
      userId: "user-1",
      isDeleted: false,
      total: 100,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      couponCode: "SAVE10",
    });

    const giveBacks = tx.coupon_user_usage.updateMany.mock.calls.filter(
      (c: any) => c[0]?.data?.count?.decrement,
    );
    // One row was deleted, so exactly one use goes back.
    expect(giveBacks).toHaveLength(1);
    // The code's counter follows the same count, on the coupon row the row
    // names rather than on the code text: the text can be released by a delete
    // and taken by another row, and this order never used that one.
    expect(tx.discount_codes.updateMany).toHaveBeenCalledWith({
      where: { id: "code-1", usedCount: { gte: 1 } },
      data: { usedCount: { decrement: 1 } },
    });
  });

  it("takes the use off the coupon the row names, not off whichever row now holds the text", async () => {
    // The delete route retires a code by releasing its text, so the same text can
    // belong to a different row a minute later. A cancel for an order placed
    // against the old row must give the use back to that row: decrementing by
    // text would take a use off a campaign this order never used, and leave the
    // old row's counter high.
    const codes = [
      { id: "old-code", discountCode: "deleted:old-code", usedCount: 3 },
      { id: "new-code", discountCode: "SAVE10", usedCount: 1 },
    ];
    tx.coupon_redemptions.findMany.mockResolvedValue([
      { id: "redemption-1", couponId: "old-code", createdAt: new Date("2026-01-01") },
    ]);
    tx.coupon_redemptions.deleteMany.mockResolvedValue({ count: 1 });
    tx.discount_codes.updateMany.mockImplementation(async (args: any) => {
      const row = codes.find((code) => code.id === args.where.id);
      if (!row) return { count: 0 };
      const floor = args.where.usedCount?.gte;
      if (floor !== undefined && row.usedCount < floor) return { count: 0 };
      if (args.data.usedCount?.decrement) row.usedCount -= args.data.usedCount.decrement;
      else row.usedCount = 0;
      return { count: 1 };
    });

    await run({
      id: oid,
      userId: "user-1",
      isDeleted: false,
      total: 100,
      status: "Paid",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      couponCode: "SAVE10",
    });

    expect(codes.find((code) => code.id === "old-code")?.usedCount).toBe(2);
    expect(codes.find((code) => code.id === "new-code")?.usedCount).toBe(1);
  });
});

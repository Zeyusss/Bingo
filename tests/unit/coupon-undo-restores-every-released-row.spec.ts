// The undo of a cancellation restores the redemption rows the cancel released,
// one for one.
//
// The cancel gives back one use per row it deletes. The undo used to ask only
// whether a row for this (order, user, coupon) was already there, and the first
// row it restored answered yes for the second - so a cancel that released two
// rows came back as one, the buyer's allowance stayed one short, and the code's
// counter stayed one low. The counter and the rows agreed with each other
// throughout, which is why the hourly reconcile cannot see it: the loss is in the
// rows.
//
// The assertions here are on the rows, not on usedCount. A test that only reads
// the counter passes on the broken code, because the broken code keeps the
// counter consistent with the rows it did not restore.
//
// The fixture is the shape the schema allows and the boot's partial unique index
// does not: two redemption rows for one coupon, written before dedupeKey existed
// and so carrying none. Nothing can create that shape now.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));

type RedemptionRow = {
  id: string;
  couponId: string;
  userId: string;
  orderId: string;
  createdAt: Date;
  dedupeKey?: string | null;
};

const rows: RedemptionRow[] = [];
const coupon = { id: "code-1", discountCode: "SAVE10", usedCount: 5, maxUses: null };

// Prisma-shaped fakes over the two stores, so the undo's reads see the undo's
// writes: the create below pushes into the same rows the "already there?" read
// answers from.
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
        findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
  orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ stateVersion: 0, stateProjection: null }) },
  products: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  coupon_redemptions: {
    findMany: jest.fn(async () => rows.map((row) => ({ ...row }))),
    findFirst: jest.fn(async (args: any) => {
      const arms: any[] = args?.where?.OR ?? [];
      const hit = rows.find((row) =>
        arms.some((arm) => {
          if (arm.id !== undefined) return row.id === arm.id;
          if (arm.dedupeKey !== undefined) return row.dedupeKey === arm.dedupeKey;
          return false;
        }),
      );
      return hit ? { id: hit.id } : null;
    }),
    deleteMany: jest.fn(async (args: any) => {
      const at = rows.findIndex((row) => row.id === args.where.id);
      if (at < 0) return { count: 0 };
      rows.splice(at, 1);
      return { count: 1 };
    }),
    create: jest.fn(async (args: any) => {
      // A duplicate _id is what Prisma reports as P2002, and inside a
      // transaction it aborts the whole thing, so nothing may rely on catching
      // it here: the read above is the refusal.
      if (rows.some((row) => row.id === args.data.id)) {
        throw Object.assign(new Error("duplicate key"), { code: "P2002" });
      }
      rows.push({ ...args.data });
      return {};
    }),
    count: jest.fn(async (args: any) =>
      rows.filter(
        (row) => row.couponId === args.where.couponId && row.userId === args.where.userId,
      ).length,
    ),
  },
  coupon_claims: { count: jest.fn().mockResolvedValue(0) },
  coupon_user_usage: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  discount_codes: {
    findUnique: jest.fn(async () => ({ usedCount: coupon.usedCount, maxUses: null })),
    // Two writers, two filters: the cancel decrements by code text with a floor,
    // the undo increments by id conditioned on the count it read.
    updateMany: jest.fn(async (args: any) => {
      const where = args.where ?? {};
      // The cancel's give-back: one row at a time, off the coupon the row names,
      // with the floor underneath it.
      if (where.id === coupon.id && where.usedCount?.gte !== undefined) {
        if (coupon.usedCount < where.usedCount.gte) return { count: 0 };
        coupon.usedCount -= args.data.usedCount.decrement;
        return { count: 1 };
      }
      if (where.id === coupon.id && where.usedCount?.lt !== undefined) {
        if (coupon.usedCount >= where.usedCount.lt) return { count: 0 };
        coupon.usedCount = args.data.usedCount;
        return { count: 1 };
      }
      // The undo's compare-and-set: the count it read, or nothing.
      if (where.id === coupon.id && where.usedCount === coupon.usedCount) {
        coupon.usedCount += args.data.usedCount.increment;
        return { count: 1 };
      }
      return { count: 0 };
    }),
  },
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn((fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
    orders: { findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}) },
    order_items: { findMany: jest.fn() },
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    ledger_entries: { findFirst: jest.fn(async () => null) },
    shops: {
      findUnique: jest.fn().mockResolvedValue({ sellerId: "seller-1", name: "shop" }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    order_events: {
    // The cancel route now reads the order's log (order-cancel-refund-on-record.ts). These fixtures
    // carry no events, so an empty log is the answer a real empty log gives.
    findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
    discount_codes: { findUnique: jest.fn(async () => coupon) },
    coupon_redemptions: {
      count: jest.fn(async (args: any) =>
        rows.filter(
          (row) => row.couponId === args.where.couponId && row.userId === args.where.userId,
        ).length,
      ),
    },
    coupon_claims: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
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

const db = prisma as any;
const oid = "64b7f0f0f0f0f0f0f0f0f0f0";
const firstRowId = "64b7f0f0f0f0f0f0f0f0f0f1";
const secondRowId = "64b7f0f0f0f0f0f0f0f0f0f2";

const cancelAndUndo = async () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await cancelOrder(
    { params: { orderId: oid }, user: { id: "user-1" } } as any,
    res,
    jest.fn(),
  );
};

beforeEach(() => {
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  rows.length = 0;
  coupon.usedCount = 5;
  // The pre-cancel state: two rows for one coupon, the shape a legacy duplicate
  // pair has, and the counter that counted both.
  rows.push(
    {
      id: firstRowId,
      couponId: "code-1",
      userId: "user-1",
      orderId: oid,
      createdAt: new Date("2026-01-01"),
      dedupeKey: null,
    },
    {
      id: secondRowId,
      couponId: "code-1",
      userId: "user-1",
      orderId: oid,
      createdAt: new Date("2026-01-02"),
      dedupeKey: null,
    },
  );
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
  processRefund.mockRejectedValue(new Error("provider down"));
  refundAlreadyIssued.mockResolvedValue("not-issued");
});

it("restores both rows the cancel released, and counts both uses again", async () => {
  expect(rows).toHaveLength(2);

  await cancelAndUndo();

  // The cancel released two, so the undo restores two. This is the assertion
  // that fails when the guard asks only whether a row for this (order, user,
  // coupon) is already there: the first restore answers for the second.
  expect(rows.map((row) => row.id).sort()).toEqual([firstRowId, secondRowId].sort());
  expect(rows.filter((row) => row.couponId === "code-1")).toHaveLength(2);

  // Both uses are counted again, so the counter is back where it started.
  expect(coupon.usedCount).toBe(5);
  const increments = tx.discount_codes.updateMany.mock.calls.filter(
    (call: any[]) => call[0]?.data?.usedCount?.increment === 1,
  );
  expect(increments).toHaveLength(2);

  // And the buyer's allowance holds both uses again.
  const tookBack = tx.coupon_user_usage.updateMany.mock.calls.filter(
    (call: any[]) => call[0]?.data?.count?.increment === 1,
  );
  expect(tookBack).toHaveLength(2);
});

it("asks whether the released row itself is back, by its id", async () => {
  await cancelAndUndo();

  const asked = tx.coupon_redemptions.findFirst.mock.calls.map((call: any[]) => call[0]);
  const idsAsked = asked.flatMap((args: any) =>
    (args?.where?.OR ?? []).filter((arm: any) => arm.id !== undefined).map((arm: any) => arm.id),
  );
  expect(idsAsked).toContain(firstRowId);
  expect(idsAsked).toContain(secondRowId);
});

it("puts each row back under the id it had, so a second undo has nothing to write", async () => {
  await cancelAndUndo();

  const created = tx.coupon_redemptions.create.mock.calls.map((call: any[]) => call[0].data);
  expect(created.map((data: any) => data.id).sort()).toEqual([firstRowId, secondRowId].sort());
  // A legacy row is restored without a key it never had: giving the second row
  // the first one's key is a duplicate the partial index refuses, and inside a
  // transaction that aborts the whole undo.
  expect(created.every((data: any) => data.dedupeKey === undefined)).toBe(true);
});

it("logs no 'already there' skip when the cancel released two rows", async () => {
  await cancelAndUndo();

  const warnings: string[] = (globalThis as any).__logger.warning.mock.calls.map(
    (call: any[]) => call[0] as string,
  );
  expect(warnings.filter((line) => line.includes("was already there"))).toHaveLength(0);
});

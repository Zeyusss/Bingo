// Row 785. A refunded order used to keep the coupon use: the buyer paid, got the money
// back, and the one-use code stayed spent. The rule is that the use comes back only when
// the buyer keeps nothing - the order was cancelled, or the parcel never arrived - and
// stays spent on every other full refund, because a full refund on a delivered order is
// either a return this schema does not record or a goodwill refund where the buyer keeps
// the parcel. That second half is the whole difference between a fair rule and an exploit,
// so it is asserted here as hard as the first.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__couponRefundLogger = logger;
  return { createLogger: () => logger };
});

import "@packages/libs/logs/structured-logger";

import {
  couponUseComesBackOnRefund,
  releaseOrderRedemptions,
} from "../../apps/order-service/src/utils/coupon-claim";
import { asTransactionClient } from "../helpers/interactive-transaction-fixture";

const logger = (globalThis as any).__couponRefundLogger;

type Row = { id: string; orderId: string; userId: string; couponId: string; createdAt: Date };

const makeTx = ({
  rows = [] as Row[],
  usedCount = 0,
  allowance = 0,
  codeRowExists = true,
}: { rows?: Row[]; usedCount?: number; allowance?: number; codeRowExists?: boolean } = {}) => {
  const state = { rows: [...rows], usedCount, allowance };
  const tx = {
    state,
    coupon_redemptions: {
      findMany: jest.fn(async ({ where }: any) =>
        state.rows
          .filter((row) => row.orderId === where.orderId && (!where.userId || row.userId === where.userId))
          .map((row) => ({ id: row.id, couponId: row.couponId, createdAt: row.createdAt })),
      ),
      deleteMany: jest.fn(async ({ where }: any) => {
        const index = state.rows.findIndex((row) => row.id === where.id);
        if (index < 0) return { count: 0 };
        state.rows.splice(index, 1);
        return { count: 1 };
      }),
    },
    discount_codes: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        // A code row the seller deleted: neither the decrement nor the floor matches
        // anything, which is the state the warning is for.
        if (!codeRowExists) return { count: 0 };
        const floor = where.usedCount?.gte;
        if (floor !== undefined) {
          if (state.usedCount < floor) return { count: 0 };
          state.usedCount -= data.usedCount.decrement;
          return { count: 1 };
        }
        const below = where.usedCount?.lt;
        if (below !== undefined) {
          if (!(state.usedCount < below)) return { count: 0 };
          state.usedCount = data.usedCount;
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
    coupon_user_usage: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const above = where.count?.gt;
        if (above !== undefined) {
          if (!(state.allowance > above)) return { count: 0 };
          state.allowance -= data.count.decrement;
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
  };
  return asTransactionClient(tx);
};

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id,
  orderId: "order-1",
  userId: "buyer-1",
  couponId: "coupon-1",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("when a refunded order's coupon use comes back", () => {
  it.each([
    ["a full refund on a parcel that never arrived", { outcome: "full_refund", caseType: "not_received", orderStatus: "Paid" }, true],
    ["a full refund on an order that was cancelled", { outcome: "full_refund", caseType: "damaged", orderStatus: "Cancelled" }, true],
    ["a full refund where the buyer kept the goods", { outcome: "full_refund", caseType: "damaged", orderStatus: "Paid" }, false],
    ["a full refund on a not-as-described case, which may have been kept", { outcome: "full_refund", caseType: "not_as_described", orderStatus: "Delivered" }, false],
    ["a partial refund on a parcel that never arrived", { outcome: "partial_refund", caseType: "not_received", orderStatus: "Paid" }, false],
    ["a replacement", { outcome: "replacement", caseType: "not_received", orderStatus: "Paid" }, false],
    ["a decision that refunds nothing", { outcome: "no_refund", caseType: "not_received", orderStatus: "Paid" }, false],
    ["a case with no type recorded", { outcome: "full_refund", caseType: null, orderStatus: "Paid" }, false],
  ])("answers %s", (_name, input, expected) => {
    expect(couponUseComesBackOnRefund(input as any)).toBe(expected);
  });
});

describe("handing the redemption rows back", () => {
  it("removes the order's rows and gives back the uses they stand for", async () => {
    const tx = makeTx({ rows: [row("r1"), row("r2")], usedCount: 5, allowance: 2 });

    const removed = await releaseOrderRedemptions({
      tx,
      orderId: "order-1",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });

    expect(removed.map((entry) => entry.couponId)).toEqual(["coupon-1", "coupon-1"]);
    expect(tx.state.rows).toHaveLength(0);
    // The code's own counter comes down by the rows removed, and the buyer's allowance
    // once per row: a use that is not given back is a buyer refused the code they never
    // got anything for.
    expect(tx.state.usedCount).toBe(3);
    expect(tx.state.allowance).toBe(0);
  });

  it("hands back nothing the second time, because the delete count is what decides", async () => {
    const tx = makeTx({ rows: [row("r1")], usedCount: 1, allowance: 1 });

    await releaseOrderRedemptions({ tx, orderId: "order-1", userId: "buyer-1", couponCode: "SAVE10" });
    const second = await releaseOrderRedemptions({
      tx,
      orderId: "order-1",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });

    expect(second).toEqual([]);
    expect(tx.state.usedCount).toBe(0);
    expect(tx.state.allowance).toBe(0);
  });

  it("does not give a use back for a row another writer removed first", async () => {
    const tx = makeTx({ rows: [], usedCount: 4, allowance: 4 });
    // The read sees a row; by the time the delete runs the cancel path has taken it.
    (tx.coupon_redemptions.findMany as any).mockResolvedValueOnce([
      { id: "gone", couponId: "coupon-1", createdAt: new Date() },
    ]);

    const removed = await releaseOrderRedemptions({
      tx,
      orderId: "order-1",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });

    expect(removed).toEqual([]);
    expect(tx.state.usedCount).toBe(4);
    expect(tx.state.allowance).toBe(4);
  });

  it("floors the code's counter rather than driving it negative", async () => {
    // A legacy duplicate redemption row: two rows for an order the counter only counted
    // once. Taking the counter below zero would stop it limiting the code at all.
    const tx = makeTx({ rows: [row("r1"), row("r2")], usedCount: 1, allowance: 2 });

    await releaseOrderRedemptions({ tx, orderId: "order-1", userId: "buyer-1", couponCode: "SAVE10" });

    expect(tx.state.usedCount).toBe(0);
    expect(logger.warning).not.toHaveBeenCalled();
  });

  it("warns, and still gives the uses back, when the code row is gone", async () => {
    const tx = makeTx({ rows: [row("r1")], usedCount: 0, allowance: 1, codeRowExists: false });

    const removed = await releaseOrderRedemptions({
      tx,
      orderId: "order-1",
      userId: "buyer-1",
      couponCode: "DELETED-CODE",
    });

    expect(removed).toHaveLength(1);
    expect(tx.state.allowance).toBe(0);
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("DELETED-CODE"));
  });

  it("gives the use back on an order whose row records no code text", async () => {
    // The rows are keyed by orderId; the text never found them. An order whose text is
    // empty kept its rows and kept the buyer's use spent, and the caller read the empty
    // answer as "nothing to give back". This is the state that made the early return a
    // defect rather than a shortcut.
    const tx = makeTx({ rows: [row("r1")], usedCount: 1, allowance: 1 });

    const removed = await releaseOrderRedemptions({ tx, orderId: "order-1", userId: "buyer-1", couponCode: null });

    expect(removed).toHaveLength(1);
    expect(tx.state.rows).toHaveLength(0);
    expect(tx.state.usedCount).toBe(0);
    expect(tx.state.allowance).toBe(0);
    // With no text on the order row, the code row id is the only identity in the log.
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("coupon-1"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("records no code text"));
  });

  it("names the code row in the log only when the order row records no code text", async () => {
    // The line exists to explain a release that no order text accounts for. On the
    // ordinary path it would fire on every refund and tell a reader nothing they did not
    // already have, so it is asserted in both directions rather than only where it fires.
    const withText = makeTx({ rows: [row("r1")], usedCount: 1, allowance: 1 });
    await releaseOrderRedemptions({ tx: withText, orderId: "order-1", userId: "buyer-1", couponCode: "SAVE10" });
    expect(logger.info).not.toHaveBeenCalled();
    expect(withText.state.usedCount).toBe(0);

    const withoutText = makeTx({ rows: [row("r1")], usedCount: 1, allowance: 1 });
    await releaseOrderRedemptions({ tx: withoutText, orderId: "order-1", userId: "buyer-1", couponCode: null });
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("coupon-1"));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("records no code text"));
  });

  it("hands back nothing the second time on an order with no code text, because the rows are consumed", async () => {
    // What holds the second call is the delete count, not the counter's floor: the first
    // call deleted the rows, so the second reads nothing to delete and pushes nothing into
    // the answer. The floor only matters when a row and its counter disagree, and nothing
    // here disagrees.
    const tx = makeTx({ rows: [row("r1")], usedCount: 1, allowance: 1 });

    await releaseOrderRedemptions({ tx, orderId: "order-1", userId: "buyer-1", couponCode: null });
    const second = await releaseOrderRedemptions({
      tx,
      orderId: "order-1",
      userId: "buyer-1",
      couponCode: null,
    });

    expect(second).toEqual([]);
    expect(tx.state.usedCount).toBe(0);
    expect(tx.state.allowance).toBe(0);
  });

  it("only takes the rows written for this order and this buyer", async () => {
    const tx = makeTx({
      rows: [row("mine"), row("other-order", { orderId: "order-2" }), row("other-buyer", { userId: "buyer-2" })],
      usedCount: 3,
      allowance: 3,
    });

    const removed = await releaseOrderRedemptions({
      tx,
      orderId: "order-1",
      userId: "buyer-1",
      couponCode: "SAVE10",
    });

    expect(removed).toHaveLength(1);
    expect(tx.state.rows.map((entry) => entry.id).sort()).toEqual(["other-buyer", "other-order"]);
  });
});

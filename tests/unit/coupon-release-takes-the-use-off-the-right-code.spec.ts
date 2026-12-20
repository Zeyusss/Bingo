// Row 698 sent me here and was already fixed by #1385. The live defect was one line away, on the
// release path: it gave the use back by the coupon's text, and the text is not an identity.
//
// A seller deletes a code; the text is released, and a new row can take it. A release that went by
// text then takes a use off the new code - a code this order never used - while the counter it
// should have come off stays high. The cancel path already paid for this lesson
// (order-cancel.ts:365-370) and the release path next door still treated the text as an identity.
//
// So this file reproduces the defect rather than asserting the new where clause: a code is used,
// deleted, and its text taken by a second code that carries its own use; then the first order's
// use is released, and the second code's counter must not move.
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  (globalThis as any).__releaseByIdLogger = logger;
  return { createLogger: () => logger };
});

import "@packages/libs/logs/structured-logger";
import { releaseOrderRedemptions } from "../../apps/order-service/src/utils/coupon-claim";
import { asTransactionClient } from "../helpers/interactive-transaction-fixture";

const logger = (globalThis as any).__releaseByIdLogger;

type Code = { id: string; discountCode: string; usedCount: number };
type Row = { id: string; orderId: string; userId: string; couponId: string; createdAt: Date };

/** A fake whose code rows are keyed by id and matched by whatever the where names - so a write by
 *  text and a write by id land on different rows, which is the whole point. */
const makeTx = ({ rows = [] as Row[], codes = [] as Code[] } = {}) => {
  const state = {
    rows: [...rows],
    codes: new Map(codes.map((code) => [code.id, { ...code }])),
  };
  const matches = (code: Code, where: any) => {
    if (where.id !== undefined && code.id !== where.id) return false;
    if (where.discountCode !== undefined && code.discountCode !== where.discountCode) return false;
    if (where.usedCount?.gte !== undefined && !(code.usedCount >= where.usedCount.gte)) return false;
    if (where.usedCount?.lt !== undefined && !(code.usedCount < where.usedCount.lt)) return false;
    return true;
  };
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
        let count = 0;
        for (const code of state.codes.values()) {
          if (!matches(code, where)) continue;
          if (data.usedCount?.decrement !== undefined) code.usedCount -= data.usedCount.decrement;
          else if (typeof data.usedCount === "number") code.usedCount = data.usedCount;
          count += 1;
        }
        return { count };
      }),
    },
    // The per-buyer allowance gives its use back too, and a give-back that matches nothing logs
    // its own warning; this fake answers as a real one would so the case is about the code row.
    coupon_user_usage: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  return asTransactionClient(tx);
};

const row = (over: Partial<Row> = {}): Row => ({
  id: "row-1",
  orderId: "order-1",
  userId: "buyer-1",
  couponId: "code-a",
  createdAt: new Date("2026-12-10T10:00:00Z"),
  ...over,
});

beforeEach(() => jest.clearAllMocks());

it("takes the use off the code row the redemption names, not off whatever now holds its text", async () => {
  const tx = makeTx({ rows: [row()], codes: [{ id: "code-a", discountCode: "TEXT10", usedCount: 1 }] });
  // The seller deletes the code, which releases the text, and a new row takes it with its own use.
  tx.state.codes.delete("code-a");
  tx.state.codes.set("code-b", { id: "code-b", discountCode: "TEXT10", usedCount: 1 });

  const removed = await releaseOrderRedemptions({
    tx,
    orderId: "order-1",
    userId: "buyer-1",
    couponCode: "TEXT10",
  });

  expect(removed).toHaveLength(1);
  // The new code keeps the use it earned. A release by text would have taken it.
  expect(tx.state.codes.get("code-b")!.usedCount).toBe(1);
  // And the miss is said out loud rather than passing for a release.
  expect(logger.warning).toHaveBeenCalledTimes(1);
  expect(String(logger.warning.mock.calls[0][0])).toContain("matched nothing to floor");
});

it("gives the use back on the code row that is still there", async () => {
  const tx = makeTx({ rows: [row()], codes: [{ id: "code-a", discountCode: "TEXT10", usedCount: 1 }] });

  await releaseOrderRedemptions({ tx, orderId: "order-1", userId: "buyer-1", couponCode: "TEXT10" });

  expect(tx.state.codes.get("code-a")!.usedCount).toBe(0);
  expect(logger.warning).not.toHaveBeenCalled();
});

it("brings each code row down by the uses its own rows stand for", async () => {
  const tx = makeTx({
    rows: [row({ id: "row-1", couponId: "code-a" }), row({ id: "row-2", couponId: "code-b" })],
    codes: [
      { id: "code-a", discountCode: "TEXT10", usedCount: 2 },
      { id: "code-b", discountCode: "TEXT10", usedCount: 2 },
    ],
  });

  await releaseOrderRedemptions({ tx, orderId: "order-1", userId: "buyer-1", couponCode: "TEXT10" });

  expect(tx.state.codes.get("code-a")!.usedCount).toBe(1);
  expect(tx.state.codes.get("code-b")!.usedCount).toBe(1);
});

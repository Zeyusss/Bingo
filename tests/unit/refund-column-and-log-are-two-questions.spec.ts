// The column and the log are two questions, and this file pins the difference rather than a bug.
//
// `orders.refundedMinor` is money COMMITTED: it rises with a decision's reservation and falls when
// `releaseRefundedMinor` gives one back. The fold's `refundedMinor` is money that MOVED: only
// `refund_settled` adds to it (order-state.ts:678), `refund_committed` sets the pending word and
// adds nothing, and no kind subtracts. So the column answers "what have we promised" and the fold
// answers "what has gone back", and they agree only on an order whose whole commitment settled with
// nothing released.
//
// The module comment in order-refund-record.ts names each reader against the source it takes: the
// buyer's status sentence folds, the owed figure and the admin and seller figures take the column.
//
// The tempting wrong fix is to make the two agree by writing an event where the column moves - a
// `refund_settled` from the release would tell the fold that money went back when nothing did, and
// would move the buyer's sentence to a figure the buyer was never told about. So the cases below
// assert the divergence exists and that the release appends nothing: a change that closes the gap
// by appending reds here.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {};
  return { __esModule: true, default: prisma, prisma, PrismaClient: class {} };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { releaseRefundedMinor } = require("../../apps/order-service/src/utils/order-refund-record");
const { deriveOrderState } = require("../../packages/utils/order-state");

// The transaction double: the row as the release reads it, and the writes it may make. The event
// writer is present and counted, because "appends nothing" is the property under test.
const txFor = (row: { refundedMinor: number; refundStatus: string | null; refundSettledMinor: number }) => ({
  orders: {
    findUnique: jest.fn(async () => ({ ...row })),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  order_events: {
    create: jest.fn(async (args: any) => args?.data ?? {}),
    findUnique: jest.fn(async () => null),
  },
});

const placed = { seq: 1, kind: "order_placed", actorType: "system", at: new Date("2026-12-01T10:00:00Z"), data: null };
const committed = (amountMinor: number) => ({
  seq: 2,
  kind: "refund_committed",
  actorType: "admin",
  at: new Date("2026-12-01T11:00:00Z"),
  data: { amountMinor, caseId: "case-1" },
});
const settled = (amountMinor: number, full = false) => ({
  seq: 3,
  kind: "refund_settled",
  actorType: "system",
  at: new Date("2026-12-01T12:00:00Z"),
  data: { amountMinor, full, caseId: "case-1" },
});

it("lowers the column on a release, and appends nothing to the log", async () => {
  const tx = txFor({ refundedMinor: 8000, refundStatus: "manual_pending", refundSettledMinor: 0 });

  const result = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 5000 });

  expect(result).toEqual({ ok: true, refundedTotal: 3000 });
  expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
  // The property: a released reservation is not a fact about a refund, so the log gains no row.
  expect(tx.order_events.create).not.toHaveBeenCalled();
});

it("leaves the fold at zero over a commitment the column records, because nothing moved", async () => {
  const tx = txFor({ refundedMinor: 8000, refundStatus: "manual_pending", refundSettledMinor: 0 });
  const released = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 5000 });
  expect(released.ok).toBe(true);
  expect((released as { refundedTotal: number }).refundedTotal).toBe(3000);

  // A commitment with nothing settled: the column says 8000 was promised, the fold says nothing
  // went back. `refund_committed` is the pending word and no figure - which is the first reason the
  // two are not copies.
  const state = deriveOrderState([placed, committed(8000)])!;
  expect(state.refundedMinor).toBe(0);
  expect(state.moneyState).toBe("refund_pending");
});

it("keeps the fold on what moved while the column drops by a release", async () => {
  // The second reason, on one row: 8000 committed, 3000 settled, then 5000 released. The column
  // ends at the money that moved (the release cannot go below it), the fold still says 3000, and
  // they agree here only because nothing is left committed beyond what settled.
  const tx = txFor({ refundedMinor: 8000, refundStatus: "manual_pending", refundSettledMinor: 3000 });
  const released = await releaseRefundedMinor({ tx, orderId: "order-1", amountMinor: 5000 });
  expect(released).toEqual({ ok: true, refundedTotal: 3000 });
  expect(tx.order_events.create).not.toHaveBeenCalled();

  const state = deriveOrderState([placed, committed(8000), settled(3000)])!;
  expect(state.refundedMinor).toBe(3000);
  expect((released as { refundedTotal: number }).refundedTotal).toBe(state.refundedMinor);
});

it("leaves the fold below the column on an order that has only promised", async () => {
  // And the ordinary shape where they disagree with nothing released at all: a decision reserved
  // the whole order and no money has moved yet. A reader that took the fold for the owed figure
  // would print nothing owed on an order where the whole total is owed.
  const state = deriveOrderState([placed, committed(8000)])!;
  const column = 8000;
  expect(state.refundedMinor).toBe(0);
  expect(column - state.refundedMinor).toBe(8000);
});

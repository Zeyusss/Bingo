// The column and the log are two questions, and this file pins the difference rather than a bug.
//
// `orders.refundedMinor` is money COMMITTED: it rises with a decision's reservation and falls when
// the reservation comes back off. The fold answers both questions separately: its `refundedMinor`
// is money that MOVED (only `refund_settled` adds to it, the `refund_settled` arm in `order-state.ts`), and its
// `committedMinor` is the sum of `refund_committed` movements less every `refund_released`
// movement. So the column and the fold's `committedMinor` answer the same question and must agree,
// and the fold's `refundedMinor` answers a different one.
//
// THIS FILE USED TO PIN THE OPPOSITE, and the history is kept on purpose rather than tidied away.
// It asserted that a release "appends nothing to the log", on the argument that a released
// reservation is not a fact about a refund - so a `refund_settled` written from the release would
// tell the fold money went back when nothing did. That argument was right about the kind and wrong
// about the conclusion: the release needed a kind of its own, not silence. Without one the column
// could go down while its log could only go up, and every reader of the fold reported more
// committed than the row held. `refund_released` is that kind, and the cases below now assert the
// agreement it buys.
//
// The module comment in order-refund-record.ts names each reader against the source it takes: the
// buyer's status sentence folds, the owed figure and the admin and seller figures take the column.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {};
  return { __esModule: true, default: prisma, prisma, PrismaClient: class {} };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { releaseRefundedMinor } = require("../../apps/order-service/src/utils/order-refund-record");
const { deriveOrderState } = require("../../packages/utils/order-state");
const { asTransactionHandle } = require("../helpers/interactive-transaction-fixture");

// The transaction double: the row as the release reads it, and the writes it may make. The event
// writer is present and counted, because the append is now one of the properties under test.
const txFor = (row: { refundedMinor: number; refundStatus: string | null; refundSettledMinor: number }) =>
  asTransactionHandle({
    orders: {
      findUnique: jest.fn(async () => ({ ...row })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_events: {
      create: jest.fn(async (args: any) => args?.data ?? {}),
      findUnique: jest.fn(async () => null),
      // The log's highest seq, read before an append; empty answers 0.
      findMany: jest.fn(async () => []),
    },
    // The version move, answered as the row these fixtures model: they carry no `stateVersion`,
    // so every append computes 1 and the reply has to be that same 1. The real modelling of the
    // version against a row store is in tests/unit/refund-release-movement.spec.ts.
    $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 }, cursor: { firstBatch: [] }, ok: 1 })),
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
/** What the release appended, in the shape the fold reads. */
const appendedByTheRelease = (tx: any) =>
  tx.order_events.create.mock.calls.map(([arg]: any, index: number) => ({
    seq: 10 + index,
    kind: arg.data.kind,
    actorType: arg.data.actorType,
    at: arg.data.at,
    data: arg.data.data ?? null,
  }));

it("a release lowers the column and appends the movement, and the fold's committed figure agrees with the column", async () => {
  const tx = txFor({ refundedMinor: 8000, refundStatus: "manual_pending", refundSettledMinor: 0 });

  const result = await releaseRefundedMinor({
    tx,
    orderId: "order-1",
    amountMinor: 5000,
    discriminator: "case-decision:case-1:released",
    actorType: "admin",
    actorId: "admin-1",
  });

  expect(result).toEqual({ ok: true, refundedTotal: 3000, movementMinor: -5000 });
  // Two writes on the row: the release's own compare-and-set, then the append's projection. The
  // first is the one that moves the figure, and it is the one this asserts.
  expect(tx.orders.updateMany).toHaveBeenCalledTimes(2);
  expect(tx.orders.updateMany.mock.calls[0][0].data.refundedMinor).toBe(3000);
  // The property: a released reservation is not money that moved, so it is its own kind and not a
  // `refund_settled` - but it is a fact, and the log gains exactly one row saying so.
  const appended = appendedByTheRelease(tx);
  expect(appended).toHaveLength(1);
  expect(appended[0]).toEqual(expect.objectContaining({ kind: "refund_released", data: { amountMinor: 5000 } }));

  // The column and the fold's committed figure are the same number now.
  const state = deriveOrderState([placed, committed(8000), ...appended] as any)!;
  expect(state.committedMinor).toBe((result as { refundedTotal: number }).refundedTotal);
  // And the fold's other figure still answers the other question: nothing moved.
  expect(state.refundedMinor).toBe(0);
});

it("records the commitment in the fold's committed figure while its moved figure stays at zero", async () => {
  const tx = txFor({ refundedMinor: 8000, refundStatus: "manual_pending", refundSettledMinor: 0 });
  const released = await releaseRefundedMinor({
    tx,
    orderId: "order-1",
    amountMinor: 5000,
    discriminator: "case-decision:case-1:released",
    actorType: "admin",
    actorId: "admin-1",
  });
  expect(released.ok).toBe(true);

  // A commitment with nothing settled: the fold's committed figure says 8000 was promised and its
  // moved figure says nothing went back. The two fold figures are not copies of each other, and
  // neither is a copy of the column.
  const state = deriveOrderState([placed, committed(8000)] as any)!;
  expect(state.committedMinor).toBe(8000);
  expect(state.refundedMinor).toBe(0);
  expect(state.moneyState).toBe("refund_pending");
});

it("keeps the fold's committed figure on the column while its moved figure stays on what moved", async () => {
  // 8000 committed, 3000 settled, then 5000 released. The column ends at the money that moved (the
  // release cannot go below it), the fold's committed figure comes to the same number, and its
  // moved figure is the 3000 that went back.
  const tx = txFor({ refundedMinor: 8000, refundStatus: "manual_pending", refundSettledMinor: 3000 });
  const released = await releaseRefundedMinor({
    tx,
    orderId: "order-1",
    amountMinor: 5000,
    discriminator: "case-decision:case-1:released",
    actorType: "admin",
    actorId: "admin-1",
  });
  expect(released).toEqual({ ok: true, refundedTotal: 3000, movementMinor: -5000 });

  const state = deriveOrderState([placed, committed(8000), settled(3000), ...appendedByTheRelease(tx)] as any)!;
  expect(state.refundedMinor).toBe(3000);
  expect(state.committedMinor).toBe(3000);
  expect((released as { refundedTotal: number }).refundedTotal).toBe(state.committedMinor);
});

it("leaves the fold's moved figure below the column on an order that has only promised", async () => {
  // And the ordinary shape where the two questions disagree with nothing released at all: a
  // decision reserved the whole order and no money has moved yet. A reader that took the fold's
  // moved figure for the owed figure would print nothing owed on an order where the whole total is
  // owed - which is why the owed figure takes the column.
  const state = deriveOrderState([placed, committed(8000)] as any)!;
  const column = 8000;
  expect(state.refundedMinor).toBe(0);
  expect(state.committedMinor).toBe(column);
  expect(column - state.refundedMinor).toBe(8000);
});

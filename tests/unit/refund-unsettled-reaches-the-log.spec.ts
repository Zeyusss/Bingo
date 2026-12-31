// Row 3842: a refund the provider failed took its money back off the order's settled marker and
// said nothing anywhere. The warning the webhook logged was the only record, and it goes to a log
// nobody reads - but the harm is worse than silence: `order-events-replay.ts` compares
// `orders.refundSettledMinor` against the fold's `refundedMinor`, the fold's settled arm can only
// add, so a release left the column below the log and every nightly run reported a correctly
// behaving order as a contradiction. A check that flags the right answer is a check people learn to
// ignore, which costs more than the silence did.
//
// The fact is one event with two halves and neither is derivable from the other: the movement, which
// the fold subtracts, and the id of the refund that failed, which is the only thing that says why.
// It is appended inside `lowerSettledMarkerForFailedRefund` rather than by the webhook that calls it,
// because that function is the recorder - it is what moved the column - and a caller that appended it
// would leave the next caller free to lower the column and say nothing.
//
// What this cut deliberately does not do: write `refund_failed`. That arm sets
// `moneyState: "refund_manual"`, which is a promise that a person will hand the money back, and a
// provider refund failing does not establish that - it may be retried, or the admin queue may
// resolve it without anyone paying by hand. The buyer is therefore not told by this write, and
// whether they should be is its own row.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

const recorded: any[] = [];
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  __esModule: true,
  recordOrderEventOnly: jest.fn(async (db: any, event: any) => {
    recorded.push({ db, event });
    return { count: 1, seq: 7 };
  }),
  recordOrderEventIn: jest.fn(async () => ({ count: 1, seq: 7 })),
  orderEventKey: jest.fn((event: any) => `${event.kind}:${event.orderId}:${event.discriminator ?? ""}`),
}));

import { lowerSettledMarkerForFailedRefund } from "../../apps/order-service/src/utils/order-refund-record";
import { applyOrderEvent, EMPTY_ORDER_STATE } from "@packages/utils/order-state";

const makeTx = (row: Record<string, unknown>) => ({
  orders: {
    findUnique: jest.fn().mockResolvedValue(row),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
});

const row = (over: Record<string, unknown> = {}) => ({
  refundSettledMinor: 10000,
  refundSettledIds: ["re_1"],
  refundSettledMovements: [
    { refundId: "re_1", amountMinor: 10000, landedMinor: 10000, paymentIntentId: "pi_1", driftKey: null },
  ],
  refundFailedIds: [] as string[],
  refundAttributedDriftKeys: [] as string[],
  ...over,
});

beforeEach(() => {
  recorded.length = 0;
});

it("records the movement it took back off the marker, in the transaction that took it", async () => {
  const tx = makeTx(row());
  const result = await lowerSettledMarkerForFailedRefund({
    tx: tx as any,
    orderId: "order-1",
    refundId: "re_1",
    amountMinor: 10000,
  });

  expect(result).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
  expect(recorded).toHaveLength(1);
  // The same handle the columns were written through, not the root client: an event that commits
  // outside the write it describes is the state the heal exists to repair.
  expect(recorded[0].db).toBe(tx);
  expect(recorded[0].event).toMatchObject({
    orderId: "order-1",
    kind: "refund_unsettled",
    actorType: "system",
    actorId: null,
    data: { amountMinor: 10000, refundId: "re_1" },
  });
  // The movement and the id, and nothing that restates the figure it leaves: the fold sums
  // movements, so an event carrying the resulting figure would be added to the ones before it.
  expect(Object.keys(recorded[0].event.data).sort()).toEqual(["amountMinor", "refundId"]);
  // One release per failed refund, so a redelivery finds its own event instead of appending a second.
  expect(recorded[0].event.discriminator).toContain("re_1");
});

it("records the movement the entry carried, not the amount the failure named", async () => {
  // A case decision can record a figure the provider never sent, so the entry is what the marker
  // counted and what comes off it. The event has to say what the column did, not what the failure
  // claimed.
  const tx = makeTx(row({
    refundSettledMinor: 12000,
    refundSettledMovements: [
      { refundId: "re_1", amountMinor: 12000, landedMinor: 12000, paymentIntentId: "pi_1", driftKey: null },
    ],
  }));

  await lowerSettledMarkerForFailedRefund({
    tx: tx as any,
    orderId: "order-1",
    refundId: "re_1",
    amountMinor: 5000,
  });

  expect(recorded[0].event.data.amountMinor).toBe(12000);
});

it("records nothing when the write did not land", async () => {
  // The claim missed, which is another writer landing on the same row: this transaction decided
  // nothing, so it must not say a movement happened.
  const tx = makeTx(row());
  tx.orders.updateMany.mockResolvedValue({ count: 0 });

  const result = await lowerSettledMarkerForFailedRefund({
    tx: tx as any,
    orderId: "order-1",
    refundId: "re_1",
    amountMinor: 10000,
  });

  expect(result).toEqual({ ok: false, reason: "conflict" });
  expect(recorded).toHaveLength(0);
});

it("records nothing when there is no movement to release", async () => {
  const tx = makeTx(row({ refundSettledIds: [], refundSettledMovements: [] }));

  const result = await lowerSettledMarkerForFailedRefund({
    tx: tx as any,
    orderId: "order-1",
    refundId: "re_1",
    amountMinor: 10000,
  });

  expect(result).toEqual({ ok: false, reason: "nothing_to_release" });
  expect(recorded).toHaveLength(0);
});

it("leaves the fold agreeing with the column after a release, which is the finding it removes", () => {
  // The two events a raise and a failed release write, folded in order. The column ends at zero and
  // so does the fold - before this cut the fold stayed at the raised figure and the nightly replay
  // named the order.
  const log = [
    { seq: 1, kind: "refund_settled", data: { amountMinor: 10000, full: false } },
    { seq: 2, kind: "refund_unsettled", data: { amountMinor: 10000, refundId: "re_1" } },
  ] as any[];
  const state = log.reduce((carried: any, event: any) => applyOrderEvent(carried, event), EMPTY_ORDER_STATE as any);

  expect(state.refundedMinor).toBe(0);
  // And the word follows the figure, which is row 4309's correction: this case asserted
  // `partly_refunded` before it, on the reading that an unsettle knows only that a movement was
  // undone. It knows one thing more when the figure reaches zero - nothing is refunded any more - and
  // the word that says part of the money came back cannot stand over a figure of zero.
  expect(state.moneyState).toBe("paid");
  expect(state.moneyState).not.toBe("partly_refunded");
});

it("clamps at zero rather than stating money the log cannot support", () => {
  const state = applyOrderEvent(
    { ...EMPTY_ORDER_STATE, refundedMinor: 4000 } as any,
    { seq: 1, kind: "refund_unsettled", data: { amountMinor: 10000 } } as any,
  );

  expect(state.refundedMinor).toBe(0);
});

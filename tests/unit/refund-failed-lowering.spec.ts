// A refund the provider created as succeeded can fail minutes later, and until now nothing
// in the tree consumed refund.failed or refund.updated: the order's settled marker kept
// counting money that never arrived, and every reader that prices money-that-moved off it
// - the hand payout's own price, the seller's revenue - was wrong for that order.
//
// These cases pin the two properties the fix lives or dies on. A lowering is a claim on one
// refund id, so a replayed failure takes nothing off twice. And a refund that failed before
// it ever raised cannot raise afterwards, because the failure writes a tombstone even when
// there is no money to take off.
//
// The row store is the shared double, so the where clauses these writers send are the ones
// that decide whether a row matches: a claim dropped from a where makes the row match and
// the figure move, which is what each case's mutation is for.

jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

// The event this writer appends is asserted in refund-unsettled-reaches-the-log.spec.ts, which is
// the case that owns it. Here it is a stub, so the columns these cases are about stay the subject.
jest.mock("../../apps/order-service/src/utils/order-events", () => ({
  __esModule: true,
  recordOrderEventOnly: jest.fn(async () => ({ count: 1, seq: 1 })),
  recordOrderEventIn: jest.fn(async () => ({ count: 1, seq: 1 })),
  orderEventKey: jest.fn((event: any) => `${event.kind}:${event.orderId}:${event.discriminator ?? ""}`),
}));
import prismaMock from "@packages/libs/prisma";
import { prismaDouble } from "../helpers/prisma-double";
import {
  lowerSettledMarkerForFailedRefund,
  raiseRefundedMinorToTotal,
  recordRefundedMinor,
  settledMarkerFor,
  settledRefundRecord,
} from "../../apps/order-service/src/utils/order-refund-record";
import { asTransactionClient } from "../helpers/interactive-transaction-fixture";
import {
  countedMovementClaim,
  movementCandidatesByAmount,
  movementReleasedByFailure,
} from "@packages/utils/settled-refund-movement";

const SCHEMA = {
  orders: [
    "id", "total", "status", "refundStatus", "refundedMinor", "refundSettledMinor",
    "refundSettledAt", "refundSettledIds", "refundSettledMovements", "refundFailedIds", "refundSettledBaseMinor",
    "refundOwedMinor", "refundNote", "updatedAt", "stateVersion", "lastEventAt", "stateProjection",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

const row = (over: Record<string, any> = {}) => ({
  id: "order-lower-1",
  total: 300,
  status: "Cancelled",
  refundStatus: "refunded",
  refundedMinor: 30_000,
  refundSettledMinor: 30_000,
  refundSettledAt: new Date("2026-12-01T00:00:00Z"),
  refundSettledIds: ["re_1"],
  refundFailedIds: [],
  refundSettledBaseMinor: null,
  refundOwedMinor: null,
  refundNote: null,
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

const install = (initial: Record<string, any>) => {
  const double = prismaDouble(SCHEMA, { orders: [{ ...initial }], order_events: [] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return {
    double,
    tx: double.client,
    state: {
      get row() {
        return double.rows.orders[0];
      },
    },
  };
};

const orderWrites = (double: any) =>
  double.calls.filter((call: any) => call.model === "orders" && call.op === "updateMany");

describe("a marker smaller than the entry the failure names", () => {
  // The clamp. A case decision can record a figure the provider never sent, and the function's own
  // note above the release says so: the entry is what the marker counted, the marker is what the
  // order carries, and where the two disagree the row can fall by less than the entry says.
  //
  // The figure this call RETURNS has to be what the row lost, not what the call asked for: the
  // caller's line prints it as "no longer counts <n> minor units as settled", and reporting the
  // asking figure there would claim an over-release the row never had - hiding exactly the shape
  // that field exists to expose. A probe on the real function found this; no case seeded a marker
  // below the entry, which is why the suite did not.
  const clamped = () =>
    row({
      refundedMinor: 5_000,
      refundSettledMinor: 5_000,
      refundSettledIds: ["re_1"],
      refundSettledMovements: [
        { refundId: "re_1", amountMinor: 10_000, landedMinor: 5_000, paymentIntentId: "pi_1" },
      ],
    });

  it("returns what the row actually lost, not the amount the failure asked to take off", async () => {
    const { state, tx } = install(clamped());

    const outcome = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });

    // The marker was 5,000 and the entry names 10,000: the row can only fall to zero.
    expect(outcome).toEqual({ ok: true, settledMinor: 0, releasedMinor: 5_000 });
    expect(state.row.refundSettledMinor).toBe(0);
    // The tombstone still lands, so the dead refund cannot raise the marker afterwards.
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });
});

describe("two refunds of one amount, each named by the provider", () => {
  // The shape the drift clear now records: one payment, two refunds of the same amount, and each
  // movement carrying its own provider id instead of an amount alone. This is what the clear could
  // not produce before `payment_drifts.refundIds` existed, and it is the case the amount arm cannot
  // decide - two entries, one figure, and only the id says which one died.
  const twoNamed = () =>
    row({
      refundedMinor: 20_000,
      refundSettledMinor: 20_000,
      refundSettledIds: ["re_1", "re_2"],
      refundSettledMovements: [
        { refundId: "re_1", amountMinor: 10_000, landedMinor: 10_000, paymentIntentId: "pi_1" },
        { refundId: "re_2", amountMinor: 10_000, landedMinor: 20_000, paymentIntentId: "pi_1" },
      ],
    });

  it("releases the refund the failure names and leaves the other one counted", async () => {
    const { state, tx } = install(twoNamed());

    const outcome = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });

    expect(outcome).toEqual({ ok: true, settledMinor: 10_000, releasedMinor: expect.any(Number) });
    // The dead refund's entry and its name are both gone; the live one keeps its own.
    expect(state.row.refundSettledMovements).toEqual([
      { refundId: "re_2", amountMinor: 10_000, landedMinor: 20_000, paymentIntentId: "pi_1" },
    ]);
    expect(state.row.refundSettledIds).toEqual(["re_2"]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });

  it("then refuses a raise that names the dead refund, which is the tombstone doing its job", async () => {
    // The row's own close condition asks that "the raise path still accepts the id the failure
    // named". It does not, and it must not: a refund the provider reported failed never moved money
    // under that id, and a retry of it reaches the provider as a new refund with a new id. The
    // property that matters is the other one - releasing one movement does not poison the live one -
    // and that is the second half of this case.
    const { state, tx } = install(twoNamed());
    await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });

    const dead = await raiseRefundedMinorToTotal({
      tx,
      orderId: state.row.id,
      totalMinor: 30_000,
      refundIds: ["re_1"],
      paymentIntentId: "pi_1",
    });
    expect(dead).toEqual({ ok: false, reason: "already_failed" });

    // And the live refund's own money is still where the release left it: the marker, the entry and
    // the name all stand, so nothing about this order has to be reconstructed by hand.
    expect(state.row.refundSettledMinor).toBe(10_000);
    expect(state.row.refundSettledIds).toEqual(["re_2"]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });
});

describe("two movements standing on one order, and which one a failure releases", () => {
  // The case the design turns on. Two movements counted from figures - no provider id on either -
  // and the earlier one fails. A release keyed on a name recomputed from the marker can only ever
  // name the last movement, so it would take the later one's entry and leave the dead money counted
  // while the figure read right. The entry carries the amount, and the release matches on it.
  const twoStanding = () =>
    row({
      refundedMinor: 15_000,
      refundSettledMinor: 15_000,
      refundSettledIds: [],
      refundSettledMovements: [
        { refundId: null, amountMinor: 10_000, landedMinor: 10_000, paymentIntentId: "pi_1" },
        { refundId: null, amountMinor: 5_000, landedMinor: 15_000, paymentIntentId: "pi_1" },
      ],
    });

  it("releases the earlier movement's own entry and leaves the later one standing", async () => {
    const { state, tx } = install(twoStanding());

    const first = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_first",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });

    expect(first).toEqual({ ok: true, settledMinor: 5_000, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMinor).toBe(5_000);
    // The later movement is untouched: its name, its amount and its figure are all still there, so
    // its own failure can still find it.
    expect(state.row.refundSettledMovements).toEqual([
      { refundId: null, amountMinor: 5_000, landedMinor: 15_000, paymentIntentId: "pi_1" },
    ]);
  });

  it("then releases the later movement when that one fails too", async () => {
    const { state, tx } = install(twoStanding());

    await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_first",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });
    const second = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_second",
      amountMinor: 5_000,
      paymentIntentId: "pi_1",
    });

    expect(second).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMinor).toBe(0);
    expect(state.row.refundSettledMovements).toEqual([]);
    expect(state.row.refundFailedIds).toEqual(["re_first", "re_second"]);
  });

  it("refuses when two movements carry the same amount, rather than guessing which one failed", async () => {
    // Two refunds of the same amount on one payment are ordinary. The amount does not identify a
    // movement by itself, so a release that took the best-looking entry would pull a live
    // movement's name and leave the dead money counted. Nothing moves, and the tombstone still
    // stops the failed refund raising again.
    const { state, tx } = install(
      row({
        refundedMinor: 20_000,
        refundSettledMinor: 20_000,
        refundSettledIds: [],
        refundSettledMovements: [
          { refundId: null, amountMinor: 10_000, landedMinor: 10_000 },
          { refundId: null, amountMinor: 10_000, landedMinor: 20_000 },
        ],
      }),
    );

    const refused = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_either",
      amountMinor: 10_000,
    });

    // Candidates exist, so this is the collision reason rather than the empty path: a person can act
    // on the first and cannot act on the second.
    expect(refused).toMatchObject({ ok: false, reason: "unidentified_movement" });
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(state.row.refundSettledMovements).toHaveLength(2);
    expect(state.row.refundFailedIds).toEqual(["re_either"]);
  });

  it("releases an entry that carries the provider's own id, whatever else stands", async () => {
    const { state, tx } = install(
      row({
        refundedMinor: 15_000,
        refundSettledMinor: 15_000,
        refundSettledIds: ["re_first"],
        refundSettledMovements: [
          { refundId: "re_first", amountMinor: 10_000, landedMinor: 10_000 },
          { refundId: null, amountMinor: 5_000, landedMinor: 15_000 },
        ],
      }),
    );

    const released = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_first",
      amountMinor: 10_000,
    });

    expect(released).toEqual({ ok: true, settledMinor: 5_000, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledIds).toEqual([]);
    expect(state.row.refundSettledMovements).toEqual([
      { refundId: null, amountMinor: 5_000, landedMinor: 15_000 },
    ]);
  });

  it("still releases a row written before the column existed, by its bare id", async () => {
    // The migration rule: an old row has ids and no movements. It releases exactly as it did
    // yesterday, on the failure's own amount, and nothing about it gets worse.
    const { state, tx } = install(
      row({ refundSettledMinor: 30_000, refundSettledIds: ["re_1"], refundSettledMovements: [] }),
    );

    const released = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(released).toEqual({ ok: true, settledMinor: 20_000, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledIds).toEqual([]);
  });
});

describe("a payment vetoes a candidate, and uniqueness is what releases one", () => {
  // The shape the reviewer drove on the first version of this cut: the admin clear records money as
  // a movement with no refund id, and a release that matched on the amount alone freed it when a
  // DIFFERENT refund of the same figure failed. Both harms came back one layer down - money that
  // settled stopped being counted, and the refund that really failed was tombstoned, so it could
  // never be counted either.
  //
  // The fix for that was first written as a precondition - an id-less entry needs the payment on
  // both sides or it is refused - and that was too wide, because only one of the three writers of a
  // movement records a payment: the clear route and the settle helper do not, so their movements
  // could never be released at all. The payment is a veto instead: it can only ever exclude a
  // candidate, never prove one, and a side that names no payment cannot disagree.
  const oneMovement = () =>
    row({
      refundedMinor: 30_000,
      refundSettledMinor: 30_000,
      refundSettledIds: [],
      refundSettledMovements: [
        { refundId: null, amountMinor: 30_000, landedMinor: 30_000, paymentIntentId: "pi_1" },
      ],
    });

  it("does not release the movement when a refund of the same amount fails on another payment", async () => {
    const { state, tx } = install(oneMovement());

    const out = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_other_payment",
      amountMinor: 30_000,
      paymentIntentId: "pi_2",
    });

    // Its own reason, not nothing_to_release: the order DOES record the money, it just cannot be
    // identified as this failure's, and a person reading the log has to be able to tell that apart
    // from a row that recorded nothing.
    expect(out).toEqual({
      ok: false,
      reason: "unidentified_movement",
      candidates: [{ amountMinor: 30_000, landedMinor: 30_000, paymentIntentId: "pi_1" }],
    });
    // The money stays counted, which is the quiet direction, and the entry is untouched.
    expect(state.row.refundSettledMinor).toBe(30_000);
    expect(state.row.refundSettledMovements).toHaveLength(1);
    // The refund that failed is still tombstoned, so it cannot raise later either.
    expect(state.row.refundFailedIds).toEqual(["re_other_payment"]);
  });

  it("releases it when the failing refund belongs to the payment the movement recorded", async () => {
    const { state, tx } = install(oneMovement());

    const out = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_this_payment",
      amountMinor: 30_000,
      paymentIntentId: "pi_1",
    });

    expect(out).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMovements).toEqual([]);
  });

  it("releases the one entry when neither side names a payment", async () => {
    // A row written before the entry carried a payment, and a failure whose refund object names
    // none. Neither side can disagree about a payment it does not have, and the entry is the only
    // one of that amount, so it is released - refusing here was the precondition rule reaching past
    // the defect and locking two of the three writers out of ever being released.
    const { state, tx } = install(
      row({
        refundedMinor: 30_000,
        refundSettledMinor: 30_000,
        refundSettledIds: [],
        refundSettledMovements: [{ refundId: null, amountMinor: 30_000, landedMinor: 30_000 }],
      }),
    );

    const out = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 30_000,
    });

    expect(out).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMovements).toEqual([]);
  });

  it("releases an entry that records no payment when the failure names one", async () => {
    // The settle helper's entries are this shape - it is handed the order id and the refund ids, not
    // the row, so it has no payment to write. The entry cannot disagree with a payment it never
    // recorded, so the veto passes it and uniqueness releases it. This is the case the precondition
    // rule got wrong: the release was unreachable for every movement these writers recorded.
    const { state, tx } = install(
      row({
        refundedMinor: 30_000,
        refundSettledMinor: 30_000,
        refundSettledIds: [],
        refundSettledMovements: [{ refundId: null, amountMinor: 30_000, landedMinor: 30_000 }],
      }),
    );

    const out = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 30_000,
      paymentIntentId: "pi_1",
    });

    expect(out).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMovements).toEqual([]);
  });

  it("keeps nothing_to_release for a row that records no movement of that amount", async () => {
    // The three harmless truths stay on the old reason: nothing raised, already lowered, or a marker
    // that predates the column. This is the shape that must not be reported as a collision.
    const { state, tx } = install(oneMovement());

    const out = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_unrelated",
      amountMinor: 7_000,
      paymentIntentId: "pi_1",
    });

    expect(out).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundSettledMinor).toBe(30_000);
  });
});

describe("a rewrite computed from a stale list", () => {
  // The lowering sets the remaining array rather than removing in place, so two lowers in flight are
  // two rewrites of one list. The second one to write must not land: a stale copy would restore the
  // entry it already released and drop the live one, and the retry then answers nothing_to_release -
  // the live movement's money counted for ever with nothing standing for it. The pin on the marker
  // is what separates the two versions, because every appended entry carries an amount of at least
  // one, so a successful lowering strictly decreases the figure.
  it("misses a rewrite computed from a stale list, rather than restoring an entry it released", async () => {
    const { state, tx } = install(
      row({
        refundedMinor: 15_000,
        refundSettledMinor: 15_000,
        refundSettledIds: [],
        refundSettledMovements: [
          { refundId: null, amountMinor: 10_000, landedMinor: 10_000, paymentIntentId: "pi_1" },
          { refundId: null, amountMinor: 5_000, landedMinor: 15_000, paymentIntentId: "pi_1" },
        ],
      }),
    );
    // The second lower reads the list as it stands before the first one writes.
    const staleRead = JSON.parse(JSON.stringify(state.row));
    await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_b",
      amountMinor: 5_000,
      paymentIntentId: "pi_1",
    });

    const staleTx = { orders: { ...tx.orders, findUnique: async () => staleRead } };
    const stale = await lowerSettledMarkerForFailedRefund({
      tx: asTransactionClient(staleTx),
      orderId: state.row.id,
      refundId: "re_a",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });

    expect(stale).toEqual({ ok: false, reason: "conflict" });
    // The row still carries exactly the entry the first lower left: the released one is not back,
    // and the live one was not dropped by a rewrite computed from a list that had moved.
    expect(state.row.refundSettledMovements).toEqual([
      { refundId: null, amountMinor: 10_000, landedMinor: 10_000, paymentIntentId: "pi_1" },
    ]);
    expect(state.row.refundSettledMinor).toBe(10_000);

    // And the live movement is still releasable afterwards, which is the thing the stale write
    // would have made impossible.
    const retry = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_a",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });
    expect(retry).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMovements).toEqual([]);
  });
});

describe("an append that would land with a stale figure", () => {
  it("misses rather than recording a movement that names a figure the row has left", async () => {
    // A concurrent write lands between this raise's read and its write. The entry names the figure
    // the marker stands at after the write, priced from the read, so a marker that moved in that
    // window would leave the entry naming a figure the row has already left. The write pins the
    // marker, so it misses and the caller reports a conflict - and no entry is appended.
    const { state, tx } = install(
      row({ refundedMinor: 0, refundSettledMinor: 0, refundSettledIds: [], refundSettledMovements: [] }),
    );
    let moved = false;
    const racy = {
      orders: {
        ...tx.orders,
        findUnique: async (args: any) => {
          const read = await tx.orders.findUnique(args);
          if (!moved) {
            moved = true;
            // The other writer's movement lands with the figure already counted.
            await tx.orders.updateMany({ where: { id: state.row.id }, data: { refundSettledMinor: 25_000 } });
          }
          return read;
        },
      },
    };

    const raised = await raiseRefundedMinorToTotal({ tx: asTransactionClient(racy), orderId: state.row.id, totalMinor: 30_000 });

    expect(raised).toEqual({ ok: false, reason: "conflict" });
    expect(state.row.refundSettledMinor).toBe(25_000);
    expect(state.row.refundSettledMovements).toEqual([]);
  });
});

describe("a refund the provider failed after it was counted as settled", () => {
  it("takes its money off once, and a replayed failure takes nothing", async () => {
    // 300.00 order settled by one 100.00 refund and other money: the refund that failed is
    // worth 100.00, so the marker goes to 200.00 and stays there on the second delivery.
    const { state, tx } = install(row({ refundSettledIds: ["re_1", "re_0"] }));

    const first = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    expect(first).toEqual({ ok: true, settledMinor: 20_000, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(state.row.refundSettledIds).toEqual(["re_0"]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);

    const replay = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    // The id is no longer in the settled list, so there is nothing to take: this is the
    // claim, and it is why a redelivery cannot subtract the same refund twice.
    expect(replay).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });

  it("writes the tombstone on a row that has never had a failed refund", async () => {
    // The ordinary row: an order that has never had a refund fail carries no `refundFailedIds`
    // field at all, because Prisma leaves an omitted String[] absent. The tombstone used to be
    // written with a `NOT: [{ refundFailedIds: { has: id } }]` in the where, and Prisma renders
    // that filter with a `$ne $$REMOVE` guard that excludes documents where the field is absent -
    // so on this row the write matched nothing and the tombstone silently never landed. Measured
    // on @prisma/client 6.10.1 against a replica set on 2026-12-16: field absent, no tombstone;
    // field materialised as [], tombstone written.
    //
    // The decision is made from the row the transaction read now, the way the raise path already
    // decides its own refusals, and the where names the id and nothing else. The double cannot
    // reproduce the driver's absent-field rendering, so this case pins the write's shape as well
    // as its effect: the where carrying a list filter again is the regression.
    const absent = row({ refundedMinor: 20_000, refundSettledIds: ["re_0"], refundSettledMinor: 20_000 });
    delete (absent as any).refundFailedIds;
    const { double, state, tx } = install(absent);

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(lowered).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
    const writes = orderWrites(double);
    expect(writes).toHaveLength(1);
    expect(Object.keys(writes[0].args.where)).toEqual(["id"]);
    expect(JSON.stringify(writes[0].args.where)).not.toContain("refundFailedIds");
  });

  it("does not write the tombstone a second time", async () => {
    // The code-side guard that replaced the where clause: the id is already on the list this
    // transaction read, so a redelivered failure adds nothing.
    const { double, state, tx } = install(
      row({ refundedMinor: 20_000, refundSettledIds: ["re_0"], refundSettledMinor: 20_000, refundFailedIds: ["re_1"] }),
    );

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(lowered).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
    expect(orderWrites(double)).toHaveLength(0);
  });

  it("writes the tombstone even when it lowers nothing, so a later raise cannot count it", async () => {
    // The refund failed before anything counted it. There is no money to take off, and the
    // row still has to say the refund is dead: without the tombstone the next raise would
    // count money the provider never sent.
    const { state, tx } = install(
      row({ refundedMinor: 20_000, refundSettledIds: ["re_0"], refundSettledMinor: 20_000 }),
    );

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    expect(lowered).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);

    // The raise that would have counted it is refused, and the refusal names the failure rather
    // than answering `conflict`: both are a person's answer, but they are not the same fact. The
    // figure it would have raised is untouched. This is the mutation's target: drop the failed-id
    // clause from the raise's where and the row matches, taking the order to its total over a
    // refund that failed.
    const raised = await raiseRefundedMinorToTotal({
      tx,
      orderId: state.row.id,
      totalMinor: 30_000,
      refundIds: ["re_1"],
    });
    expect(raised).toEqual({ ok: false, reason: "already_failed" });
    expect(state.row.refundedMinor).toBe(20_000);
    expect(state.row.refundSettledMinor).toBe(20_000);
  });

  it("tombstones one refund without blocking another", async () => {
    // The tombstone is per refund. A failure of re_1 says nothing about re_2, which is a
    // different refund of the same order.
    const { state, tx } = install(row({ refundedMinor: 20_000, refundSettledMinor: 20_000, refundSettledIds: ["re_1"] }));

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_1", amountMinor: 10_000 });
    const raised = await raiseRefundedMinorToTotal({
      tx,
      orderId: state.row.id,
      totalMinor: 30_000,
      refundIds: ["re_2"],
    });

    expect(raised).toEqual({ ok: true, refundedTotal: 30_000 });
    expect(state.row.refundSettledIds).toEqual(["re_2"]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });

  it("lowers two refunds of the same amount once each", async () => {
    const { state, tx } = install(row({ refundSettledIds: ["re_1", "re_2"] }));

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_1", amountMinor: 10_000 });
    expect(state.row.refundSettledMinor).toBe(20_000);

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_2", amountMinor: 10_000 });
    expect(state.row.refundSettledMinor).toBe(10_000);
    expect(state.row.refundFailedIds).toEqual(["re_1", "re_2"]);
  });

  it("floors at zero rather than going negative", async () => {
    // The marker holds less than the refund was worth - a partial that was already lowered,
    // or a row whose marker never reached the refund's amount. Subtracting the refund would
    // read a negative settled figure, which every reader prices as money back twice.
    const { state, tx } = install(row({ refundedMinor: 5_000, refundSettledMinor: 5_000, refundSettledIds: ["re_1"] }));

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(lowered).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMinor).toBe(0);
  });

  it("never lowers a marker that predates the id lists", async () => {
    // The row was written before the lists existed, so its empty settled list says "money I
    // cannot name" rather than "no money". A failure must not be read as a licence to lower
    // it, and the refusal is what the caller logs.
    const { state, tx, double } = install(
      row({ refundSettledIds: undefined, refundFailedIds: undefined }),
    );

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    expect(lowered).toEqual({ ok: false, reason: "nothing_to_release" });
    expect(state.row.refundSettledMinor).toBe(30_000);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
    // The only write is the tombstone: no figure was touched on a row whose list cannot say
    // what it counted.
    const writes = orderWrites(double);
    expect(writes).toHaveLength(1);
    expect(writes[0].args.data.refundSettledMinor).toBeUndefined();
  });

  it("writes only the tombstone when there is nothing to take off", async () => {
    const { double, tx, state } = install(row({ refundSettledIds: ["re_0"] }));

    await lowerSettledMarkerForFailedRefund({ tx, orderId: state.row.id, refundId: "re_9", amountMinor: 1_000 });

    const writes = orderWrites(double);
    expect(writes).toHaveLength(1);
    expect(writes[0].args.data).toEqual({
      // A single id pushes as a value; Prisma takes either shape.
      refundFailedIds: { push: "re_9" },
      updatedAt: expect.any(Date),
    });
  });
});

describe("a refund recorded with its id, then failed", () => {
  it("leaves the row where it started, and refuses to count the refund again", async () => {
    // The whole path in one row: the raise records the money and names the refund in the same
    // write, the failure takes that money back off, and a later raise of the same refund is
    // refused because the tombstone is on the row. Net zero, once, in both directions.
    const { state, tx } = install(
      row({ refundStatus: "pending", refundedMinor: 0, refundSettledMinor: null, refundSettledIds: [] }),
    );

    const recorded = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: 10_000,
      orderTotalMinor: 30_000,
      moneyMoved: true,
      refundId: "re_1",
    });
    expect(recorded).toEqual({
      ok: true,
      refundedTotal: 10_000,
      overTotal: false,
      // The fact this case guards is that a refund which later fails leaves the row where it
      // started, and the lowering below is the assertion. These two are the object compared whole:
      // 100.00 recorded on a 300.00 order, none of it past the total.
      committedRawMinor: 10_000,
      pastTotalMinor: 0,
      // The increment the guarded write made, which the success shape reports as its own field:
      // the whole amount here, because this row carries no commitment for it to absorb. Measured
      // from the writer, not assumed from `amountMinor` - a partly committed row moves less.
      movementMinor: 10_000,
    });
    expect(state.row.refundSettledMinor).toBe(10_000);
    expect(state.row.refundSettledIds).toEqual(["re_1"]);

    const lowered = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });
    expect(lowered).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMinor).toBe(0);
    expect(state.row.refundSettledIds).toEqual([]);
    expect(state.row.refundFailedIds).toEqual(["re_1"]);

    // The same refund cannot be counted again: the raise's refusal is the failed list, not the
    // figure, because a refusal on the figure would block a legitimate later refund.
    const again = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: 10_000,
      orderTotalMinor: 30_000,
      moneyMoved: true,
      refundId: "re_1",
    });
    expect(again).toEqual({
      ok: false,
      reason: "conflict",
      alreadyRefunded: 10_000,
      remaining: 20_000,
    });
    expect(state.row.refundSettledMinor).toBe(0);
  });
});

/** Every NOT in a where, wherever it sits, so a claim can be checked as a shape. */
const notsIn = (node: any, out: any[] = []): any[] => {
  if (!node || typeof node !== "object") return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === "NOT") out.push(value);
    else notsIn(value, out);
  }
  return out;
};

describe("how a refusal is written", () => {
  it("decides every id refusal in code, so no write carries a list condition", () => {
    // The invariant inverted. These refusals used to be NOT clauses in the where; that form cannot
    // be expressed against a document whose list field is absent - which an omitted String[] is,
    // on most rows - so a write carrying it refuses the rows it exists to let through. Every
    // refusal is now decided in code, from the row the write's own transaction read, and this case
    // is what keeps the where free of them.
    const { tx, double, state } = install(
      row({ refundedMinor: 20_000, refundStatus: "pending", refundSettledIds: ["re_0"] }),
    );

    return (async () => {
      await raiseRefundedMinorToTotal({
        tx,
        orderId: state.row.id,
        totalMinor: 30_000,
        refundIds: ["re_2"],
      });
      await recordRefundedMinor({
        tx,
        orderId: state.row.id,
        amountMinor: 1_000,
        orderTotalMinor: 30_000,
        moneyMoved: true,
        refundId: "re_3",
      });

      const nots = orderWrites(double).flatMap((write: any) => notsIn(write.args.where));
      expect(nots).toHaveLength(0);
    })();
  });

  it("refuses an id the row already reported failed, at the allocation", () => {
    // The failed half of the allocation's claim, which is the half that was live: nothing else on
    // that path reads refundFailedIds, so without this refusal a charge.refunded could count a
    // refund the provider already failed. The settled half is unreachable - the plan excludes ids
    // the marker holds - which is why the case drives the failed one.
    const { tx, double, state } = install(
      row({ refundedMinor: 10_000, refundStatus: "pending", refundFailedIds: ["re_failed"] }),
    );

    return (async () => {
      const out = await recordRefundedMinor({
        tx,
        orderId: state.row.id,
        amountMinor: 5_000,
        orderTotalMinor: 30_000,
        moneyMoved: true,
        refundId: "re_failed",
      });

      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.reason).toBe("conflict");
      expect(orderWrites(double)).toHaveLength(0);
    })();
  });
});

describe("an id enters the settled list only with the money it names", () => {
  it("names nothing on a record that adds nothing, at the second door as well", () => {
    // The same rule holds where the ids are decided, not only in the write the clear uses: the
    // four checkout-refund arms call settledRefundRecord with ids and pin no id claim of their
    // own, so a push there on a row already at its total would be the same defect by another
    // door - an id that a later failure can subtract, for money this write did not add.
    const atTotal = settledRefundRecord(
      { total: 300, refundStatus: "pending", refundSettledMinor: 30_000 },
      new Date("2026-12-11T00:00:00Z"),
      ["re_9"],
    );
    expect(atTotal.refundSettledMinor).toEqual({ increment: 0 });
    expect(atTotal).not.toHaveProperty("refundSettledIds");

    // And the other direction: a record that does add money names the refund it added.
    const below = settledRefundRecord(
      { total: 300, refundStatus: "pending", refundSettledMinor: 10_000 },
      new Date("2026-12-11T00:00:00Z"),
      ["re_9"],
    );
    expect(below.refundSettledMinor).toEqual({ increment: 20_000 });
    expect(below.refundSettledIds).toEqual({ push: ["re_9"] });
  });
});

describe("a raise that has no provider refund behind it", () => {
  it("records no id claim, so a failure can never take its money off", () => {
    // The three sites whose money a provider refund cannot reverse - the admin clear of an
    // unattributed refund, the hand payout and its remainder - must not invent an id: an id
    // recorded for money no refund moved would let a failure of that refund subtract it.
    const without = settledMarkerFor({
      currentMarker: null,
      statusBefore: "manual_pending",
      amountMovedMinor: 30_000,
      committedTotalAfterMinor: 30_000,
      now: new Date("2026-12-11T00:00:00Z"),
    }).data;
    expect(without).not.toHaveProperty("refundSettledIds");

    // And a site that does know its refunds carries them in the same data object as the
    // figure they explain, so the two cannot be written apart.
    const withIds = settledMarkerFor({
      currentMarker: 10_000,
      statusBefore: "pending",
      amountMovedMinor: 5_000,
      committedTotalAfterMinor: 15_000,
      now: new Date("2026-12-11T00:00:00Z"),
      refundIds: ["re_1", "re_2"],
    }).data;
    expect(withIds).toMatchObject({
      refundSettledMinor: { increment: 5_000 },
      refundSettledIds: { push: ["re_1", "re_2"] },
    });
  });
});

describe("a failure's own amount is not the entry's", () => {
  // The provider's refund object carries the refund's amount, and on a whole-intent refund covering
  // several orders that figure is the intent's, not one order's share of it. This row counted its
  // own share, so the marker has to come off by what the entry moved: the failure's amount is a
  // figure the provider never took back from THIS order, and subtracting it takes off money a
  // different order's refund accounted for.
  //
  // The fixture models a whole-intent refund allocated across orders: the failure names 10_000
  // because that is what the provider refunded, and this order's entry is 3_000 of it. It is not
  // evidence that the payload lies about its own amount.
  const allocatedAcrossOrders = () =>
    row({
      refundedMinor: 10_000,
      refundSettledMinor: 10_000,
      refundSettledIds: ["re_1"],
      refundSettledMovements: [
        { refundId: "re_1", amountMinor: 3_000, landedMinor: 3_000 },
        { refundId: null, amountMinor: 7_000, landedMinor: 10_000 },
      ],
    });

  it("lowers the marker by the entry's amount, not by the failure's", async () => {
    const { state, tx } = install(allocatedAcrossOrders());

    const released = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_1",
      amountMinor: 10_000,
    });

    // 7_000 left, not 0: the 7_000 movement on this order is money that really moved.
    expect(released).toEqual({ ok: true, settledMinor: 7_000, releasedMinor: expect.any(Number) });
    expect(state.row.refundSettledMinor).toBe(7_000);
    // The entry that failed is gone and the one that did not is still standing, with its own figures.
    expect(state.row.refundSettledMovements).toEqual([
      { refundId: null, amountMinor: 7_000, landedMinor: 10_000 },
    ]);
    // The tombstone is written in the same update as the figure, so the two cannot disagree about
    // which refund this write was about.
    expect(state.row.refundFailedIds).toEqual(["re_1"]);
  });
});

describe("a refund larger than the room it was raised against", () => {
  // The row's own driven case: a raise against a 100.00 capacity for a 150.00 refund moves 10000,
  // and the failure that follows names the refund's own 15000. Before the entry carried both
  // figures no candidate matched, the answer was nothing_to_release, and the 10000 the marker had
  // counted for that refund stayed counted with the tombstone stopping it ever raising again.
  const raisedAgainstRoom = () =>
    row({
      total: 100,
      refundedMinor: 10_000,
      refundSettledMinor: 10_000,
      refundSettledIds: [],
      refundSettledMovements: [
        {
          refundId: null,
          amountMinor: 10_000,
          refundMinor: 15_000,
          landedMinor: 10_000,
          paymentIntentId: "pi_1",
        },
      ],
      refundFailedIds: [],
    });

  it("releases the entry when the failure names the refund's own figure", async () => {
    const { state, tx } = install(raisedAgainstRoom());

    const outcome = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_big",
      amountMinor: 15_000,
      paymentIntentId: "pi_1",
    });

    expect(outcome).toEqual({ ok: true, settledMinor: 0, releasedMinor: expect.any(Number) });
    // The movement is gone with its money: what moved on the order was 10000, and that is what the
    // marker loses - not the 15000 the refund was for, which the order never counted.
    expect(state.row.refundSettledMovements).toEqual([]);
  });


  it("still suppresses the raise, and still releases, on one entry carrying both figures", () => {
    // Two callers ask about the same entry with two different numbers, and both have to see it.
    // The claim brings what the movement moved, because that is the money the row counts; the
    // release brings the refund's own amount, because that is what the failure names. When the
    // preference for `refundMinor` was inferred inside the helper instead of named at the call,
    // the claim compared 10000 against 15000, found nothing, and stopped suppressing money the
    // row already counts - a regression shipped inside the fix that created these entries.
    const entry = {
      refundId: null,
      amountMinor: 10_000,
      refundMinor: 15_000,
      landedMinor: 10_000,
      paymentIntentId: "pi_1",
    };

    const claim = countedMovementClaim({
      movements: [entry],
      refundId: null,
      amountMinor: 10_000,
      totalMinor: 10_000,
      markerMinor: 10_000,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("one");

    const released = movementReleasedByFailure({
      movements: [entry],
      refundId: "re_big",
      amountMinor: 15_000,
      paymentIntentId: "pi_1",
    });
    expect(released?.entry.refundMinor).toBe(15_000);
    expect(released?.entry.amountMinor).toBe(10_000);
  });

  it("still releases an entry written before the field existed, by what it moved", async () => {
    // The fallback, driven rather than assumed: an entry with no `refundMinor` and a failure naming
    // the figure it moved releases exactly as it did before this cut.
    const { state, tx } = install(
      row({
        refundSettledMovements: [
          { refundId: null, amountMinor: 10_000, landedMinor: 10_000, paymentIntentId: "pi_1" },
        ],
      }),
    );

    const outcome = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_legacy",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });

    expect(outcome).toEqual({ ok: true, settledMinor: 20_000, releasedMinor: expect.any(Number) });
  });

  it("refuses when two entries name the same refund figure, rather than guessing", async () => {
    const { state, tx } = install(
      row({
        refundedMinor: 20_000,
        refundSettledMinor: 20_000,
        refundSettledIds: [],
        refundSettledMovements: [
          { refundId: null, amountMinor: 10_000, refundMinor: 15_000, landedMinor: 10_000, paymentIntentId: "pi_1" },
          { refundId: null, amountMinor: 10_000, refundMinor: 15_000, landedMinor: 20_000, paymentIntentId: "pi_1" },
        ],
      }),
    );

    const outcome = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: "re_big",
      amountMinor: 15_000,
      paymentIntentId: "pi_1",
    });

    expect(outcome.ok).toBe(false);
    expect((outcome as any).reason).toBe("unidentified_movement");
  });
});

describe("a stored refundMinor that is not a figure names nothing", () => {
  // The field is written only when a writer had a positive whole number of minor units, so a stored
  // 0, a negative or a non-integer is a value no writer produces. It is read as an entry written
  // before the field existed: it matches on what it moved, which is the direction that can still
  // release the money rather than the one that leaves it counted.
  //
  // Both readers are pinned here, on the same entry, because the rule is one function now: the
  // release's matcher and the refusal's candidate list have to answer the same question about the
  // same value. Each of the four values below is the same answer on both sides.
  const entry = (refundMinor: number) => ({
    refundId: null,
    amountMinor: 10_000,
    refundMinor,
    landedMinor: 10_000,
    paymentIntentId: "pi_1",
  });

  it.each([0, -5_000, 15_000.5])("falls back to what it moved when refundMinor is %s", (value) => {
    const released = movementReleasedByFailure({
      movements: [entry(value)],
      refundId: "re_x",
      amountMinor: 10_000,
      paymentIntentId: "pi_1",
    });
    expect(released?.entry.amountMinor).toBe(10_000);
    expect(released?.matchedBy).toBe("payment");

    // The value itself is not a name, so a failure naming it finds nothing.
    expect(
      movementReleasedByFailure({
        movements: [entry(value)],
        refundId: "re_x",
        amountMinor: 15_000,
        paymentIntentId: "pi_1",
      }),
    ).toBeNull();

    // And the refusal's candidate list names the entry the release would have taken, at the figure
    // it took it at - the two halves cannot disagree about one value.
    expect(movementCandidatesByAmount({ movements: [entry(value)], amountMinor: 10_000, match: "refund" })).toHaveLength(1);
    expect(movementCandidatesByAmount({ movements: [entry(value)], amountMinor: 15_000, match: "refund" })).toHaveLength(0);
  });

  it("still names a positive whole figure, so the fallback is a fallback and not the rule", () => {
    const released = movementReleasedByFailure({
      movements: [entry(15_000)],
      refundId: "re_x",
      amountMinor: 15_000,
      paymentIntentId: "pi_1",
    });
    expect(released?.entry.refundMinor).toBe(15_000);

    expect(
      movementReleasedByFailure({
        movements: [entry(15_000)],
        refundId: "re_x",
        amountMinor: 10_000,
        paymentIntentId: "pi_1",
      }),
    ).toBeNull();

    expect(movementCandidatesByAmount({ movements: [entry(15_000)], amountMinor: 15_000, match: "refund" })).toHaveLength(1);
    expect(movementCandidatesByAmount({ movements: [entry(15_000)], amountMinor: 10_000, match: "refund" })).toHaveLength(0);
  });
});

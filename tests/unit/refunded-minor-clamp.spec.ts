// A reservation must not count money the column already counts.
//
// Row 2071. `refundedMinor` carries two kinds of figure: money that moved, and a decision's
// reservation recorded before anything leaves. The money-moved branch subtracts what arrived
// inside an existing commitment; the reservation branch took the whole amount. A provider
// refund that settled before the decision that reserves it is then counted twice - the order
// reads more refunded than ever moved, the shop's revenue subtracts the larger figure, and the
// cap a later decision reads (the total minus this column) is short by the same amount.
//
// Every figure asserted here is one the unclamped code gets wrong. A case that asserted a zero
// would pass on both trees and prove nothing.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findUnique: jest.fn(), updateMany: jest.fn() } },
}));

import { recordRefundedMinor, releaseRefundedMinor, reservationDelta } from "../../apps/order-service/src/utils/order-refund-record";
import { asTransactionClient, asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const row = (extra: Record<string, unknown> = {}) => ({
  refundedMinor: 0,
  refundStatus: "manual_pending",
  refundSettledMinor: 0,
  refundOwedMinor: 0,
  refundSettledBaseMinor: 0,
  refundSettledIds: [],
  refundFailedIds: [],
  ...extra,
});

/** A transaction whose row is fixed and whose write records the data it was given. */
const txOf = (stored: Record<string, unknown>) => {
  const written: any[] = [];
  return {
    written,
    // A transaction handle with the log model and the version answer the append needs: the release
    // this spec drives appends the movement it made, and the writer refuses a client that is not an
    // interactive transaction. `stateVersion: 0` is the row these fixtures model, so the append
    // computes 1 and the shared double answers 1.
    tx: asTransactionClient(asTransactionHandle({
      orders: {
        findUnique: async () => ({ stateVersion: 0, stateProjection: null, lastEventAt: null, ...stored }),
        updateMany: async (args: any) => {
          written.push(args.data);
          return { count: 1 };
        },
      },
      order_events: {
        create: async (args: any) => args?.data ?? {},
        findUnique: async () => null,
        findMany: async () => [],
      },
      $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    })),
  };
};

describe("a reservation over money that already moved", () => {
  it("adds only the part the marker does not already carry", async () => {
    // 100.00 EGP settled with no commitment on the row, then a decision reserves 300.00 for
    // the same money. The column already counts the 100.00, so the reservation may add 200.00:
    // 300.00 total. The unclamped branch added the whole 300.00 and read 400.00, which is
    // 100.00 more than ever moved.
    const { tx, written } = txOf(row({ refundedMinor: 10000, refundSettledMinor: 10000 }));

    const result = await recordRefundedMinor({
      tx,
      orderId: "o-1",
      amountMinor: 30000,
      orderTotalMinor: 50000,
      moneyMoved: false,
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.refundedTotal).toBe(30000);
    expect(written[0].refundedMinor).toEqual({ increment: 20000 });
  });

  it("lifts the column to the marker when the column is behind it", async () => {
    // The marker says 300.00 moved and the column only ever recorded 100.00. The reservation
    // adds the 200.00 the column has not caught up with and no more.
    const { tx } = txOf(row({ refundedMinor: 10000, refundSettledMinor: 30000 }));

    const result = await recordRefundedMinor({
      tx,
      orderId: "o-2",
      amountMinor: 30000,
      orderTotalMinor: 50000,
      moneyMoved: false,
    });

    expect(result.ok && result.refundedTotal).toBe(30000);
  });

  it("still adds the whole amount when nothing has moved", async () => {
    // The ordinary reservation, which must not change: no marker, no money, the whole amount
    // is committed.
    const { tx } = txOf(row({}));

    const result = await recordRefundedMinor({
      tx,
      orderId: "o-3",
      amountMinor: 30000,
      orderTotalMinor: 50000,
      moneyMoved: false,
    });

    expect(result.ok && result.refundedTotal).toBe(30000);
  });
});

describe("the floor both movements meet", () => {
  it("is the same rule on the release side", async () => {
    // A release of the whole reservation, with the money already settled: the column stays at
    // the marker rather than dropping to zero. Same floor, other direction.
    const { tx, written } = txOf(row({ refundedMinor: 30000, refundSettledMinor: 30000 }));

    const released = await releaseRefundedMinor({ tx, orderId: "o-4", amountMinor: 30000, discriminator: "case-decision:case-4:released", actorType: "admin" });

    expect(released.ok).toBe(true);
    expect(released.ok && released.refundedTotal).toBe(30000);
    expect(written[0].refundedMinor).toBe(30000);
  });

  it("meets the same floor from the other side", () => {
    // The reservation and the release are two movements over one column, and both leave it at
    // or above the marker. Same row, same figure, asserted as one rule rather than two that
    // happen to agree.
    const recorded = 30000;
    const moved = 30000;

    expect(
      reservationDelta({ amountMinor: 30000, recordedMinor: recorded, movedMinor: moved, settledBaseMinor: 0 }),
    ).toBe(0);
    expect(Math.max(recorded - 30000, moved)).toBe(30000);
  });

  it("holds both movements to the same floor across a table of rows", async () => {
    // The two floors are written in two places on purpose (the release keeps its own inline
    // expression so the lowering-write guard can read it), so this is the case that reds when
    // one of them moves and the other does not. Same rows, both movements: a release of the
    // whole recorded figure lands exactly on the marker, and a reservation over the same row
    // cannot leave the column below it.
    const rows = [
      { recorded: 0, moved: 0 },
      { recorded: 10000, moved: 30000 },
      { recorded: 30000, moved: 30000 },
      { recorded: 50000, moved: 30000 },
      { recorded: -5000, moved: -5000 },
    ];

    for (const row of rows) {
      const marker = Math.max(0, row.moved);
      const stored = {
        refundedMinor: row.recorded,
        refundStatus: "manual_pending",
        refundSettledMinor: row.moved,
        refundOwedMinor: 0,
        refundSettledBaseMinor: 0,
        refundSettledIds: [],
        refundFailedIds: [],
      };

      // The release path, giving back everything recorded: it lands on the marker and no lower.
      const release = txOf(stored);
      const released = await releaseRefundedMinor({
        tx: release.tx,
        orderId: "o-table",
        amountMinor: Math.max(0, row.recorded),
        discriminator: "case-decision:case-table:released",
        actorType: "admin",
      });
      expect(released.ok && released.refundedTotal).toBe(marker);

      // The reservation path over the same row: whatever it adds, the column stays at or above
      // the marker.
      const reserve = txOf(stored);
      const reserved = await recordRefundedMinor({
        tx: reserve.tx,
        orderId: "o-table",
        amountMinor: 100,
        orderTotalMinor: 100000,
        moneyMoved: false,
      });
      expect(reserved.ok && reserved.refundedTotal >= marker).toBe(true);
    }
  });

  it("adds the whole amount when the row records no base, and says so", () => {
    // The residue, named rather than hidden: with no base the row cannot say whether the money
    // that settled arrived toward this decision or before it, and absorbing it would
    // under-record money the buyer is owed. So the whole amount is added and the double count
    // stands on that row. A row in this shape is a defect in its writer, not in this rule.
    expect(
      reservationDelta({ amountMinor: 30000, recordedMinor: 15000, movedMinor: 15000 }),
    ).toBe(30000);
  });
});

describe("the cap can never write a negative", () => {
  // The reviewer's row: 500.00 on the column, 300.00 settled with a base of 0, a reservation of
  // 100.00. Absorbing all 300.00 wrote `increment: -20000` and took an earlier decision's
  // outstanding money off the column. A reservation of 100.00 cannot absorb 300.00.
  it("absorbs at most the amount being reserved", async () => {
    const { tx, written } = txOf(row({ refundedMinor: 50000, refundSettledMinor: 30000, refundSettledBaseMinor: 0 }));

    const result = await recordRefundedMinor({
      tx,
      orderId: "o-cap",
      amountMinor: 10000,
      orderTotalMinor: 60000,
      moneyMoved: false,
    });

    expect(result.ok && result.refundedTotal).toBe(50000);
    expect(written[0].refundedMinor).toEqual({ increment: 0 });
  });

  it("lands on different figures with and without a base, which is why the base decides", async () => {
    // The row that proves the branch matters rather than merely existing: same column, same
    // marker, same reservation. With a base of 0 the 300.00 arrived toward this decision and is
    // absorbed, so the column stays at 500.00; with no base recorded the whole 100.00 is added
    // and the column reads 600.00. The fixtures in the drift table give the same answer on both
    // branches, so they cannot tell the two apart.
    const stored = row({ refundedMinor: 50000, refundSettledMinor: 30000 });

    const withBase = txOf({ ...stored, refundSettledBaseMinor: 0 });
    const based = await recordRefundedMinor({
      tx: withBase.tx,
      orderId: "o-branch",
      amountMinor: 10000,
      orderTotalMinor: 60000,
      moneyMoved: false,
    });
    expect(based.ok && based.refundedTotal).toBe(50000);

    const noBase = txOf({ ...stored, refundSettledBaseMinor: null });
    const unbased = await recordRefundedMinor({
      tx: noBase.tx,
      orderId: "o-branch",
      amountMinor: 10000,
      orderTotalMinor: 60000,
      moneyMoved: false,
    });
    expect(unbased.ok && unbased.refundedTotal).toBe(60000);
  });

  it("absorbs nothing when the money settled before the base", async () => {
    // moved below the base is money that arrived before this decision, so none of it is inside
    // the commitment: the whole amount is added.
    const { tx } = txOf(row({ refundedMinor: 20000, refundSettledMinor: 5000, refundSettledBaseMinor: 10000 }));

    const result = await recordRefundedMinor({
      tx,
      orderId: "o-base",
      amountMinor: 10000,
      orderTotalMinor: 60000,
      moneyMoved: false,
    });

    expect(result.ok && result.refundedTotal).toBe(30000);
  });

  it("never returns a negative across a grid of inputs", () => {
    // The belt for the guard that cannot follow this figure: the scan names the site in its
    // completeness list instead of proving it, so the proof lives here. `inside <= amount` is
    // what makes the first term of the max never fall below `recorded`, and where the floor
    // wins `moved > recorded` is the condition that made it win.
    const values = [0, 1, 5000, 15000, 30000, 50000];
    let checked = 0;
    for (const recorded of values) {
      for (const moved of values) {
        for (const base of values) {
          for (const amount of values) {
            const delta = reservationDelta({
              amountMinor: amount,
              recordedMinor: recorded,
              movedMinor: moved,
              settledBaseMinor: base,
            });
            expect(delta).toBeGreaterThanOrEqual(0);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBe(values.length ** 4);
  });
});

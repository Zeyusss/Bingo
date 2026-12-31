// Money that arrives against a commitment the row already carries is already counted there.
//
// Measured on the live stack (row 1499): a 1,000.00 order, a 300.00 case decision that sends
// nothing, a 200.00 refund the provider then pays, and 100.00 by hand. Straight after the
// provider's 200.00 was recorded the order read `refundedMinor` 50000 against
// `refundSettledMinor` 20000, so the record said 500.00 had gone back when 200.00 had, the
// seller's revenue was short by the 200.00 that the same figure is subtracted from, and the
// cap a later decision reads (total minus `refundedMinor`) was short with it.
//
// The decision's 300.00 is the reservation; the provider's 200.00 is that reservation
// settling. `refundedMinor` counts money committed, so the second write has nothing to add.
// What separates that from a refund on an order with no decision at all is the cap and the
// base it was measured from, both of them on the row: `refundOwedMinor` plus
// `refundSettledBaseMinor` is the obligation, and money inside what is left of it is money
// the row already counts.

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findUnique: jest.fn(async () => null), updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  client.$transaction = jest.fn(async (work: (tx: any) => Promise<unknown>) => work(require("../helpers/interactive-transaction-fixture").transactionView(client)));
  return { __esModule: true, default: client, prisma: client };
});

import { netRevenueOf } from "@packages/utils/order-status";
import { orderMoneyOf } from "@packages/utils/order-money";
import { committedRefundDelta, recordRefundedMinor } from "../../apps/order-service/src/utils/order-refund-record";
import { asTransactionClient } from "../helpers/interactive-transaction-fixture";

const TOTAL_MINOR = 100_000;

/**
 * One row, one transaction, and a projection that answers only what the caller selected.
 *
 * That last part is the point: `refundOwedMinor` and `refundSettledBaseMinor` are what
 * decides this arithmetic, and a fake that hands back the whole row whatever the select
 * says would pass while the real query returned neither field. Here a field the writer
 * forgot to select reads as absent, which is exactly what Prisma would return.
 */
const txWith = (row: Record<string, any>) => {
  // The reader side stays typed as the row this spec seeds, so a live row can be handed to the
  // fold without casting it there. The writer side is deliberately loose: this harness applies
  // whatever columns a write carries, which is the point of a double.
  const state = { row: { ...row } as ReturnType<typeof decidedRow>, selects: [] as Record<string, unknown>[] };
  const writable = state.row as unknown as Record<string, any>;
  const apply = (data: Record<string, any>) => {
    for (const [key, value] of Object.entries(data ?? {})) {
      if (value && typeof value === "object" && "increment" in (value as any)) {
        writable[key] = Math.round(Number(writable[key] ?? 0)) + Number((value as any).increment);
      } else {
        writable[key] = value;
      }
    }
  };
  const tx = {
    orders: {
      findUnique: jest.fn(async ({ select }: any) => {
        state.selects.push(select ?? {});
        const projected: Record<string, any> = {};
        for (const key of Object.keys(select ?? {})) projected[key] = writable[key] ?? null;
        return projected;
      }),
      updateMany: jest.fn(async ({ data }: any) => {
        apply(data);
        return { count: 1 };
      }),
    },
  };
  return { state, tx: asTransactionClient(tx) };
};

const decidedRow = (over: Record<string, any> = {}) => ({
  id: "order-1499",
  total: 1_000,
  paymentMethod: "card",
  platformFeeMinor: 100_00, // the platform's 10%, so the seller's cut is the figure the row reads
  platformFeeRecordedAt: new Date("2026-11-01T00:00:00Z"),
  refundedMinor: 30_000, // the decision's 300.00, committed and not yet moved
  refundStatus: "manual_pending",
  refundSettledMinor: 0,
  refundOwedMinor: 30_000, // the cap the decision wrote
  refundSettledBaseMinor: 0, // nothing had settled when it was taken
  refundUnattributedAt: null, // the drift marker the fold reads; no drift on this row
  ...over,
});

describe("what a refund that really moved adds to the committed figure", () => {
  it("adds nothing when the movement settles a commitment the row already carries, and still raises the marker", async () => {
    const { state, tx } = txWith(decidedRow());

    const outcome = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: 20_000,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
    });

    // The reproduction's frame 1: 300.00 committed, 200.00 settled, not 500.00 committed.
    expect(state.row.refundedMinor).toBe(30_000);
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(outcome).toEqual({
      ok: true,
      refundedTotal: 30_000,
      overTotal: false,
      // The fact this case guards is unchanged and is now visible in the outcome rather than only in
      // the row: a movement that settles a commitment the row already carries commits NOTHING new,
      // so the commitment figure is 0 while the marker still rises by the 200.00 that moved. The two
      // fields are added because the object is compared whole; the zero is the assertion.
      committedRawMinor: 0,
      pastTotalMinor: 0,
      // And the movement is 0 as well, on a call that asked for 200.00: the row already carried the
      // commitment, so the guarded write made no increment. This is the case that shows the field is
      // the movement rather than the amount - measured from the writer, not derived from the argument.
      movementMinor: 0,
    });
    // On a row whose status is still a reservation the marker prices the revenue, so the
    // 200.00 that moved is subtracted once and the 100.00 still to be paid by hand is not.
    expect(netRevenueOf(state.row)).toBe(800);
  });

  it("prices the settled row at what was kept, which is where the 200.00 used to go missing", async () => {
    // The register's final readback, after the 100.00 hand remainder cleared owed and base:
    // status Paid, refundStatus refunded, and the committed figure carrying both the
    // provider's 200.00 and the hand's 100.00. 1,000.00 less 300.00 is 700.00 kept; before
    // this change the same three steps left 500.00 committed and the seller 200.00 short.
    const settled = decidedRow({
      refundedMinor: 30_000,
      refundStatus: "refunded",
      refundSettledMinor: 30_000,
      refundOwedMinor: null,
      refundSettledBaseMinor: null,
    });

    expect(netRevenueOf(settled)).toBe(700);
    expect(orderMoneyOf(settled).sellerEarning).toBe(630);
  });

  it("selects the cap and its base, so the decision above is made from the row rather than from an absent field", async () => {
    const { state, tx } = txWith(decidedRow());

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 20_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    const select = state.selects[0] as Record<string, unknown>;
    expect(select).toHaveProperty("refundOwedMinor", true);
    expect(select).toHaveProperty("refundSettledBaseMinor", true);
  });

  it("adds the excess when the movement straddles the obligation: 200.00 covered and 50.00 outside", async () => {
    // A 200.00 cap on a base of 0 is the whole obligation, and 250.00 moves: 200.00 of it is
    // the commitment settling, the other 50.00 is money no commitment ever counted.
    const { state, tx } = txWith(decidedRow({ refundedMinor: 20_000, refundOwedMinor: 20_000 }));

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 25_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    expect(state.row.refundedMinor).toBe(25_000); // 200.00 already counted, plus the 50.00 outside
    expect(state.row.refundSettledMinor).toBe(25_000); // all of it moved
    expect(netRevenueOf(state.row)).toBe(750);
  });

  it("counts only what is left of the obligation when part of it has already settled", async () => {
    // Base 200.00, cap 100.00: the decision committed 300.00. 250.00 of it has settled, so
    // 50.00 of the obligation is left, and the 100.00 that moves is 50.00 inside and 50.00 out.
    const { state, tx } = txWith(
      decidedRow({
        refundedMinor: 30_000,
        refundOwedMinor: 10_000,
        refundSettledBaseMinor: 20_000,
        refundSettledMinor: 25_000,
      }),
    );

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 10_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    expect(state.row.refundedMinor).toBe(35_000);
    expect(state.row.refundSettledMinor).toBe(35_000);
  });

  it("adds the whole movement on an order with no cap, which is every refund no decision touched", async () => {
    const { state, tx } = txWith(decidedRow({ refundedMinor: 0, refundOwedMinor: null, refundSettledBaseMinor: null }));

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 20_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    expect(state.row.refundedMinor).toBe(20_000);
    expect(state.row.refundSettledMinor).toBe(20_000);
  });

  it("adds the whole movement on a cap with no base, because that obligation cannot be reconstructed", async () => {
    // A row written before `refundSettledBaseMinor` existed. Absorbing would need the figure
    // the cap was measured from, and guessing it as zero would under-record money that left,
    // so these rows keep the arithmetic they had: the add is the record.
    const { state, tx } = txWith(decidedRow({ refundSettledBaseMinor: null }));

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 20_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    expect(state.row.refundedMinor).toBe(50_000);
    expect(state.row.refundSettledMinor).toBe(20_000);
  });

  it("is the arithmetic stated once, so a straddle reads the same through the helper and the writer", () => {
    // 200.00 covered and 50.00 outside, spelled out where nothing else can hide it.
    expect(committedRefundDelta({ movedMinor: 25_000, owedMinor: 20_000, settledBaseMinor: 0, settledBeforeMinor: 0 })).toEqual({
      committedMinor: 5_000,
      insideCommitmentMinor: 20_000,
    });
    expect(committedRefundDelta({ movedMinor: 20_000, owedMinor: 20_000, settledBaseMinor: 0, settledBeforeMinor: 0 })).toEqual({
      committedMinor: 0,
      insideCommitmentMinor: 20_000,
    });
    expect(committedRefundDelta({ movedMinor: 20_000, owedMinor: 0, settledBaseMinor: 0, settledBeforeMinor: 0 })).toEqual({
      committedMinor: 20_000,
      insideCommitmentMinor: 0,
    });
    expect(committedRefundDelta({ movedMinor: 20_000, owedMinor: 30_000, settledBaseMinor: null, settledBeforeMinor: 0 })).toEqual({
      committedMinor: 20_000,
      insideCommitmentMinor: 0,
    });
    // A settled figure past the obligation leaves no room, and a movement there is all outside.
    expect(committedRefundDelta({ movedMinor: 5_000, owedMinor: 10_000, settledBaseMinor: 0, settledBeforeMinor: 30_000 })).toEqual({
      committedMinor: 5_000,
      insideCommitmentMinor: 0,
    });
  });

  it("leaves a reservation alone, because a reservation is not money that moved", async () => {
    const { state, tx } = txWith(decidedRow({ refundedMinor: 0, refundOwedMinor: null, refundSettledBaseMinor: null }));

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 30_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: false });

    expect(state.row.refundedMinor).toBe(30_000);
    expect(state.row.refundSettledMinor).toBe(0);
    expect(netRevenueOf(state.row)).toBe(1_000);
  });
});

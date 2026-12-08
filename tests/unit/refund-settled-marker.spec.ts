// A settled partial refund kept the order at full value in every reporting reader.
//
// Measured: a 300.00 order with 150.00 refunded showed 300.00 kept and 0.00 refunds on the
// seller's Payments page and on the Total Revenue card, while the wallet - which reads the
// ledger - said 135.00 available. The money was right and the reports were wrong, because
// "this refund settled" was a fact the caller passed in (`moneyMoved`) and never wrote on
// the row, so the row could not answer the question the readers ask.
//
// `orders.refundSettledMinor` is that fact. These cases drive the real writers and the real
// reader over one row, and pin the arithmetic the design lives or dies on: a second partial
// refund increments, a part-then-full raises the marker by the difference rather than
// assigning the total, a reservation moves nothing, and a released reservation leaves the
// marker alone.

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: { findUnique: jest.fn(async () => null), updateMany: jest.fn(async () => ({ count: 1 })) },
    ledger_entries: { findMany: jest.fn(async () => []) },
  };
  client.$transaction = jest.fn(async (work: (tx: any) => Promise<unknown>) => work(client));
  return { __esModule: true, default: client, prisma: client };
});

import { netRevenueOf } from "@packages/utils/order-status";
import { orderMoneyOf } from "@packages/utils/order-money";
import { sellerDetailSelect, userDetailSelect } from "@packages/libs/user-view";
import {
  recordRefundedMinor,
  raiseRefundedMinorToTotal,
  releaseRefundedMinor,
} from "../../apps/order-service/src/utils/order-refund-record";

const TOTAL = 300;
const TOTAL_MINOR = 30_000;

const orderRow = (over: Record<string, any> = {}) => ({
  id: "order-refund-1",
  total: TOTAL,
  paymentMethod: "card",
  platformFeeMinor: 30_00,
  platformFeeRecordedAt: new Date("2026-11-01T00:00:00Z"),
  refundedMinor: null,
  refundStatus: null,
  refundUnattributedAt: null,
  refundSettledMinor: null,
  refundSettledAt: null,
  ...over,
});

/**
 * One row, one transaction. The fake applies what the writers send, including Prisma's
 * increment and decrement shapes, so the figures these cases read back are the ones the
 * writers actually produced rather than numbers this file computed.
 */
const txWith = (row: Record<string, any>) => {
  const state = { row: { ...row } };
  const apply = (data: Record<string, any>) => {
    for (const [key, value] of Object.entries(data ?? {})) {
      if (value && typeof value === "object" && "increment" in (value as any)) {
        state.row[key] = Math.round(Number(state.row[key] ?? 0)) + Number((value as any).increment);
      } else if (value && typeof value === "object" && "decrement" in (value as any)) {
        state.row[key] = Math.round(Number(state.row[key] ?? 0)) - Number((value as any).decrement);
      } else {
        state.row[key] = value;
      }
    }
  };
  const tx = {
    orders: {
      findUnique: jest.fn(async () => ({ ...state.row })),
      updateMany: jest.fn(async ({ data }: any) => {
        apply(data);
        return { count: 1 };
      }),
    },
  };
  return { state, tx };
};

describe("the settled marker on an order's refund", () => {
  it("subtracts a settled partial refund from revenue, and writes it in the same update as the committed figure", async () => {
    const { state, tx } = txWith(orderRow());

    const outcome = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: 15_000,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
    });

    expect(outcome).toEqual({ ok: true, refundedTotal: 15_000, overTotal: false });
    expect(state.row.refundedMinor).toBe(15_000);
    expect(state.row.refundSettledMinor).toBe(15_000);
    // One write, both fields: a marker written apart from the amount is how the two drift.
    expect(tx.orders.updateMany).toHaveBeenCalledTimes(1);
    const data = tx.orders.updateMany.mock.calls[0][0].data;
    expect(data).toHaveProperty("refundedMinor");
    expect(data).toHaveProperty("refundSettledMinor");
    // 300.00 order, 150.00 back: the reader answers the half that was kept.
    expect(netRevenueOf(state.row)).toBe(150);
    expect(orderMoneyOf(state.row).sellerEarning).toBe(135);
  });

  it("increments on a second settled partial, so revenue answers the remainder", async () => {
    const { state, tx } = txWith(orderRow());

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 15_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });
    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 10_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    expect(state.row.refundedMinor).toBe(25_000);
    expect(state.row.refundSettledMinor).toBe(25_000);
    expect(netRevenueOf(state.row)).toBe(50);
  });

  it("raises the marker by the difference on a part-then-full refund, never to the total twice", async () => {
    const { state, tx } = txWith(orderRow());

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 15_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });
    const raised = await raiseRefundedMinorToTotal({ tx, orderId: state.row.id, totalMinor: TOTAL_MINOR });

    expect(raised).toEqual({ ok: true, refundedTotal: TOTAL_MINOR });
    expect(state.row.refundedMinor).toBe(TOTAL_MINOR);
    // The arithmetic the design turns on: 150.00 settled, then the remaining 150.00. The
    // marker reads 300.00, not 450.00.
    expect(state.row.refundSettledMinor).toBe(TOTAL_MINOR);
    expect(netRevenueOf(state.row)).toBe(0);
  });

  it("moves nothing on a reservation, so a committed refund that has not settled is not revenue lost", async () => {
    const { state, tx } = txWith(orderRow());

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 15_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: false });

    expect(state.row.refundedMinor).toBe(15_000);
    expect(state.row.refundSettledMinor).toBeNull();
    expect(netRevenueOf(state.row)).toBe(TOTAL);
  });

  it("leaves the marker alone when a reservation is released, because that money never moved", async () => {
    const { state, tx } = txWith(orderRow({ refundedMinor: 15_000 }));

    const released = await releaseRefundedMinor({ tx, orderId: state.row.id, amountMinor: 15_000 });

    expect(released).toEqual({ ok: true, refundedTotal: 0 });
    expect(state.row.refundedMinor).toBe(0);
    expect(state.row.refundSettledMinor).toBeNull();
    expect(netRevenueOf(state.row)).toBe(TOTAL);
  });

  it("reads a row written before the column by the status rule it was always read by", async () => {
    // No marker: the status rule, unchanged. A settled full refund reads zero revenue, and
    // a row whose status is a reservation status still reads full - the defect this change
    // fixes for new rows, and the class the one-off pass exists for on old ones.
    expect(netRevenueOf(orderRow({ refundedMinor: TOTAL_MINOR, refundStatus: "refunded" }))).toBe(0);
    expect(netRevenueOf(orderRow({ refundedMinor: 15_000, refundStatus: "pending" }))).toBe(TOTAL);
  });

  it("gives the ledger the same money the forced status gives it, so a reversal is the same row", () => {
    // `settledViewOf` in seller-ledger-write.ts answered this question by rewriting the
    // status when the caller said the money moved. The marker answers it on the row. The
    // two views have to price the same order the same way, or the ledger's reversal would
    // change size when the status rule stops being the source of truth.
    const settledPartial = orderRow({ refundedMinor: 15_000, refundSettledMinor: 15_000, refundStatus: "pending" });
    const forcedView = orderRow({ refundedMinor: 15_000, refundStatus: "refunded" });

    expect(orderMoneyOf(settledPartial)).toEqual(orderMoneyOf(forcedView));
    // Spelled out, so a failure says which figure moved: 300.00 - 150.00 kept, 10% of the
    // kept 150.00 as the platform's cut, 135.00 to the seller.
    expect(orderMoneyOf(settledPartial).netRevenue).toBe(150);
    expect(orderMoneyOf(settledPartial).sellerEarning).toBe(135);
  });

  it("carries the marker in both admin order projections, so the detail screens can price a settled partial", () => {
    // The projection is where a reader loses the column: these two feed admin-service's
    // seller detail and user detail, and both price orders with the money module.
    const sellerOrders = (sellerDetailSelect() as any).shop.select.orders.select;
    const userOrders = (userDetailSelect() as any).orders.select;
    expect(sellerOrders.refundSettledMinor).toBe(true);
    expect(userOrders.refundSettledMinor).toBe(true);
  });

  it("lets the status rule win when a full refund follows a partial, so a stale marker cannot price it as kept", () => {
    // A partial settled and set the marker to 150.00. The rest was then refunded by a
    // status-only writer - the refund job, the webhook's promotion, a hand refund - which
    // moves the status and the committed figure and not the marker. The row is refunded in
    // full, so it must price at zero; reading the marker first would report 150.00 kept.
    const stale = orderRow({ refundedMinor: TOTAL_MINOR, refundSettledMinor: 15_000, refundStatus: "refunded" });

    expect(netRevenueOf(stale)).toBe(0);
    expect(orderMoneyOf(stale).sellerEarning).toBe(0);
  });

  it("adds to the marker rather than assigning the committed total, so a reservation taken after it is not read as settled", async () => {
    // The marker says what the provider has paid back. `refundedMinor` also holds
    // reservations, which are money that has not moved, so the two are not the same figure
    // and cannot be written from one another. A reservation taken after the marker was set
    // raises the committed figure and not the marker; the next settled write must therefore
    // add what moved to the marker. Assigning the committed total instead would read that
    // reservation as settled money and take it off revenue a second time.
    const { state, tx } = txWith(
      orderRow({ refundedMinor: 15_000, refundSettledMinor: 15_000, refundStatus: "manual_pending" }),
    );

    // 100.00 reserved for the same order: committed, not settled.
    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 10_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: false });
    expect(state.row.refundedMinor).toBe(25_000);
    expect(state.row.refundSettledMinor).toBe(15_000);

    // Then 50.00 actually moves.
    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 5_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    expect(state.row.refundedMinor).toBe(30_000);
    // 150.00 already settled plus the 50.00 that just moved. Assigning the committed total
    // would read 300.00 here, the reservation included.
    expect(state.row.refundSettledMinor).toBe(20_000);
    expect(netRevenueOf(state.row)).toBe(100);
  });
});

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

// The row store is the shared double: it applies what the writers send, including
// Prisma's increment and decrement shapes, refuses a field the schema does not
// declare, and answers updateMany's count from the where it was given. So the figures
// these cases read back are the ones the writers produced, not numbers this file computed.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import prismaMock from "@packages/libs/prisma";
import { netRevenueOf } from "@packages/utils/order-status";
import { deriveOrderState } from "@packages/utils/order-state";
import { prismaDouble } from "../helpers/prisma-double";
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

const SCHEMA = {
  orders: [
    "id", "stateVersion", "stateProjection", "lastEventAt", "shopId", "userId", "user", "products", "total", "status",
    "sessionId", "paymentIntentId", "deliveryStatus", "address", "paymentMethod", "couponCode",
    "discount", "shippingFee", "notes", "shippingAddressId", "shippingAddressSnapshot",
    "discountAmount", "createdAt", "updatedAt", "recoveryEmailSentAt", "recoveryEmailAttempts",
    "recoveryEmailLastAttemptAt", "checkoutExpiresAt", "deliveredAt", "deliveryConfirmedAt",
    "deliveryConfirmReminderSentAt", "deliveryDisputedAt", "deliveryDisputeNote", "items", "shop",
    "isDeleted", "deletedAt", "refundStatus", "refundUnattributedAt", "refundedMinor",
    "refundSettledMinor", "refundSettledAt", "refundSettledBaseMinor", "platformFeeMinor",
    "fundsHeldBy", "cashRemittedAt", "cashRemittedBy", "platformFeeRecordedAt",
    "needsReconciliationAt", "reconciliationReason", "reconciliationKind",
    "reconciliationClearedAt", "reconciliationClearedBy", "reconciliationClearedReason",
    "chargebackLostMinor", "chargebackLostAt", "chargebackDisputeId", "refundAttempts",
    "refundLastAttemptAt", "refundNotifiedAt", "refundNote", "refundOwedMinor", "sweepAttemptedAt",
    "refundSettledIds", "refundSettledMovements", "refundFailedIds",
    "paidIntentSeenAt", "notifyPendingAt", "notifiedAt", "notifyAttempts", "lastNotifyError",
    "notifyLeaseUntil", "notifyAbandonedAt", "lastPaymentError", "paymentFailureCount",
    "estimatedDeliveryAt", "estimatedDeliverySource", "fundsFrozenAt", "openCaseId",
    "releasedMinor", "releaseNumber", "releaseRefusedAt", "releaseRefusedReason",
    "releaseRefusedCaseId",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
  ledger_entries: [
    "id", "orderId", "caseId", "shopId", "account", "entryType", "amountMinor", "currency",
    "direction", "reference", "availableAt", "memo", "idempotencyKey", "createdAt",
  ],
};

/**
 * One row, one row store. The double applies what the writers send, including Prisma's
 * increment and decrement shapes, so the figures these cases read back are the ones the
 * writers actually produced rather than numbers this file computed. `state.row` is the
 * double's live row, read after the write rather than captured before it.
 */
const install = (row: Record<string, any>) => {
  const double = prismaDouble(SCHEMA, { orders: [{ ...row }], ledger_entries: [], order_events: [] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return {
    double,
    tx: double.client,
    state: {
      get row() {
        // Typed as the row this spec seeded, so a live row can be handed to a reader that
        // requires its fields without casting it here.
        return double.rowsOf<ReturnType<typeof orderRow>>("orders")[0];
      },
    },
  };
};

describe("the settled marker on an order's refund", () => {
  it("subtracts a settled partial refund from revenue, and writes it in the same update as the committed figure", async () => {
    const { state, tx, double } = install(orderRow());

    const outcome = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: 15_000,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
    });

    expect(outcome).toEqual({
      ok: true,
      refundedTotal: 15_000,
      overTotal: false,
      // The fact this case guards is the marker beside the figure, and it is asserted on the row
      // below. The two fields are here because the object is compared whole: 150.00 committed on a
      // 500.00 order, none of it past the total.
      committedRawMinor: 15_000,
      pastTotalMinor: 0,
      // The increment the write made, reported on the success shape: the whole amount on this row,
      // which carries no commitment to absorb it. Measured from the writer rather than derived.
      movementMinor: 15_000,
    });
    expect(state.row.refundedMinor).toBe(15_000);
    expect(state.row.refundSettledMinor).toBe(15_000);
    // One write, both fields: a marker written apart from the amount is how the two drift.
    const writes = double.calls.filter((call) => call.model === "orders" && call.op === "updateMany");
    expect(writes).toHaveLength(1);
    const data = writes[0].args.data;
    expect(data).toHaveProperty("refundedMinor");
    expect(data).toHaveProperty("refundSettledMinor");
    // 300.00 order, 150.00 back: the reader answers the half that was kept.
    expect(netRevenueOf(state.row)).toBe(150);
    expect(orderMoneyOf(state.row).sellerEarning).toBe(135);
  });

  it("increments on a second settled partial, so revenue answers the remainder", async () => {
    const { state, tx } = install(orderRow());

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 15_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });
    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 10_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: true });

    expect(state.row.refundedMinor).toBe(25_000);
    expect(state.row.refundSettledMinor).toBe(25_000);
    expect(netRevenueOf(state.row)).toBe(50);
  });

  it("raises the marker by the difference on a part-then-full refund, never to the total twice", async () => {
    const { state, tx } = install(orderRow());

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
    const { state, tx } = install(orderRow());

    await recordRefundedMinor({ tx, orderId: state.row.id, amountMinor: 15_000, orderTotalMinor: TOTAL_MINOR, moneyMoved: false });

    expect(state.row.refundedMinor).toBe(15_000);
    expect(state.row.refundSettledMinor).toBeNull();
    expect(netRevenueOf(state.row)).toBe(TOTAL);
  });

  it("leaves the marker alone when a reservation is released, because that money never moved", async () => {
    // Row 2035: the release is guarded on the state the reservation sits in, so the row has to
    // carry one - a reservation on a "refunded" row is the state that must not be lowered.
    const { state, tx } = install(orderRow({ refundedMinor: 15_000, refundStatus: "manual_pending" }));

    // Inside the caller's transaction, the way both real callers run it: the release now appends
    // the movement it made, and the event writer refuses a client it cannot tell from a root one.
    const released = await tx.$transaction((handle: any) =>
      releaseRefundedMinor({
        tx: handle,
        orderId: state.row.id,
        amountMinor: 15_000,
        // The release has to say what it is: a default key here would be a key nobody chose.
        discriminator: "case-decision:case-1:released",
        actorType: "admin",
      }),
    );

    expect(released).toEqual({ ok: true, refundedTotal: 0, movementMinor: -15_000 });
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
    const { state, tx } = install(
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

describe("the raise writes the settlement into the order's own log", () => {
  const settled = (double: any) => double.rows.order_events.filter((row: any) => row.kind === "refund_settled");

  it("appends what the raise moved, and the fold reads the refund as settled", async () => {
    // Both callers - the webhook's refunded-orders loop and the late-settlement route - raised the
    // column and the marker and appended nothing, so the buyer's page folded a log whose last money
    // fact was the commitment and read the refund as pending over money that had gone back.
    const { tx, double } = install(orderRow());

    const raised = await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });

    expect(raised).toEqual({ ok: true, refundedTotal: TOTAL_MINOR });
    const events = settled(double);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ amountMinor: TOTAL_MINOR, full: true, caseId: null, refundKey: "re_1" });
    expect(events[0].idempotencyKey).toBe("refund_settled:order-refund-1:provider-refund:re_1");
    expect(events[0].actorType).toBe("system");
  });

  it("states the difference on a part-then-full refund, so the fold does not count the first part twice", async () => {
    const { tx, double } = install(orderRow({ refundedMinor: 15_000, refundSettledMinor: 15_000, refundStatus: "pending" }));

    await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_2"] });

    const events = settled(double);
    expect(events).toHaveLength(1);
    // The rest of the order, not the order: 15,000 already recorded, 15,000 this write moved.
    expect(events[0].data.amountMinor).toBe(15_000);
    expect(events[0].data.full).toBe(true);

    const at = new Date(events[0].at);
    const state = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "buyer", at, data: null },
      { seq: 2, kind: "payment_settled", actorType: "system", at, data: null },
      { seq: 3, kind: "refund_settled", actorType: "system", at, data: { amountMinor: 15_000, full: false } },
      { seq: 4, kind: "refund_settled", actorType: "system", at, data: events[0].data },
    ]);
    expect(state?.moneyState).toBe("refunded");
    // The fold's own figure: the two parts, not the total plus a part.
    expect(state?.refundedMinor).toBe(TOTAL_MINOR);
  });

  it("gives each order on one charge its own event", async () => {
    // The webhook loop runs per order, and one provider refund can raise several of them: the ids are
    // the same across those orders and the order is what makes the key unique.
    const first = install(orderRow());
    const second = install(orderRow({ id: "order-refund-2" }));

    await raiseRefundedMinorToTotal({ tx: first.tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });
    await raiseRefundedMinorToTotal({ tx: second.tx, orderId: "order-refund-2", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });

    expect(settled(first.double)).toHaveLength(1);
    expect(settled(second.double)).toHaveLength(1);
  });

  it("names no refund key when the raise counted a list", async () => {
    const { tx, double } = install(orderRow());

    await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1", "re_2"] });

    const events = settled(double);
    expect(events).toHaveLength(1);
    expect(events[0].idempotencyKey).toBe("refund_settled:order-refund-1:provider-refund:re_1+re_2");
    expect(events[0].data.refundKey).toBeNull();
  });

  it("claims the row the raise left when it appends the event", async () => {
    const { tx, double } = install(orderRow());

    await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });

    const claims = double.calls
      .filter((call: any) => call.model === "orders" && call.op === "updateMany")
      .map((call: any) => call.args?.where);
    const appendClaim = claims[claims.length - 1];
    expect(appendClaim).toEqual({ id: "order-refund-1", refundedMinor: TOTAL_MINOR });
  });
});

describe("the raise states the money that moved, not the column's shortfall", () => {
  const settled = (double: any) => double.rows.order_events.filter((row: any) => row.kind === "refund_settled");

  it("records the whole charge when a reservation had already committed part of it", async () => {
    // Muse's row, traced: a case decision reserved 300.00 of a 1,000.00 order through
    // `recordRefundedMinor` with no money moved, which raises the committed figure and leaves the
    // marker at nothing. The provider then refunds the whole charge. The column's shortfall is
    // 700.00 and the money that moved is 1,000.00; a marker written with the shortfall would record
    // 700.00 of the 1,000.00 that went back, and `full` would read false over a fully refunded order.
    const { tx, double } = install(
      orderRow({ total: 1000, refundedMinor: 300_00, refundSettledMinor: null, refundStatus: "manual_pending" }),
    );

    const raised = await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: 1000_00, refundIds: ["re_1"] });

    expect(raised).toEqual({ ok: true, refundedTotal: 1000_00 });
    expect(double.rows.orders[0].refundSettledMinor).toBe(1000_00);
    const events = settled(double);
    expect(events).toHaveLength(1);
    expect(events[0].data.amountMinor).toBe(1000_00);
    expect(events[0].data.amountMinor).not.toBe(700_00);
    expect(events[0].data.full).toBe(true);
  });

  it("adds only what the marker had not already counted", async () => {
    // The other direction: 400.00 of real money is already in the marker on a 1,000.00 order, so
    // this raise adds the remaining 600.00 - not the column's shortfall and not the total, either of
    // which would count the 400.00 twice in the fold.
    const { tx, double } = install(
      orderRow({ total: 1000, refundedMinor: 400_00, refundSettledMinor: 400_00, refundStatus: "pending" }),
    );

    await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: 1000_00, refundIds: ["re_2"] });

    expect(double.rows.orders[0].refundSettledMinor).toBe(1000_00);
    const events = settled(double);
    expect(events).toHaveLength(1);
    expect(events[0].data.amountMinor).toBe(600_00);
    expect(events[0].data.full).toBe(true);
  });

  it("appends nothing when the marker already stands at the total", async () => {
    // A raise whose committed figure was behind a marker that already says the whole order settled
    // moves no money: the column catches up with the marker and there is no settlement to record.
    const { tx, double } = install(
      orderRow({ total: 300, refundedMinor: 100_00, refundSettledMinor: 300_00, refundStatus: "manual_pending" }),
    );

    await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_3"] });

    expect(settled(double)).toHaveLength(0);
  });
});

describe("a raise on a row whose decision reserved the whole order", () => {
  const settled = (double: any) => double.rows.order_events.filter((row: any) => row.kind === "refund_settled");

  it("records the movement the column could not, and the fold leaves refund_pending", async () => {
    // The shape the early return used to swallow: a decision reserved the whole 300.00, so the
    // committed column is at the total with no money moved and the marker at nothing. The provider
    // then refunds the whole charge. The column needs nothing and the marker needs all of it, and the
    // old return wrote neither - the caller marked the row refunded over a marker of 0 and a log
    // whose last money fact was the commitment.
    const { tx, double } = install(
      orderRow({ total: 300, refundedMinor: TOTAL_MINOR, refundSettledMinor: null, refundStatus: "manual_pending" }),
    );

    const raised = await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });

    expect(raised).toEqual({ ok: true, refundedTotal: TOTAL_MINOR });
    expect(double.rows.orders[0].refundSettledMinor).toBe(TOTAL_MINOR);
    const events = settled(double);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ amountMinor: TOTAL_MINOR, full: true });

    const at = new Date(events[0].at);
    const state = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "buyer", at, data: null },
      { seq: 2, kind: "payment_settled", actorType: "system", at, data: null },
      { seq: 3, kind: "refund_committed", actorType: "system", at, data: { amountMinor: TOTAL_MINOR } },
      { seq: 4, kind: events[0].kind, actorType: events[0].actorType, at, data: events[0].data },
    ]);
    expect(state?.moneyState).not.toBe("refund_pending");
    expect(state?.moneyState).toBe("refunded");
  });

  it("counts a duplicate as success, and does not throw", async () => {
    // The row a redelivery can leave behind: the event is in the log and the marker never caught up.
    // The writer answers zero for a key it already holds, and that zero has to count as success here
    // or the marker raise rolls back on every retry. The double is seeded with that event, keyed the
    // way this raise keys it.
    const { tx, double } = install(
      orderRow({ total: 300, refundedMinor: TOTAL_MINOR, refundSettledMinor: null, refundStatus: "manual_pending" }),
    );
    double.rows.order_events.push({
      id: "evt-existing",
      orderId: "order-refund-1",
      seq: 1,
      at: new Date("2026-12-01T00:00:00Z"),
      kind: "refund_settled",
      actorType: "system",
      actorId: null,
      idempotencyKey: "refund_settled:order-refund-1:provider-refund:re_1",
      data: { amountMinor: TOTAL_MINOR, full: true, caseId: null, refundKey: "re_1" },
    });

    const raised = await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });

    expect(raised).toEqual({ ok: true, refundedTotal: TOTAL_MINOR });
    // The marker caught up, and no second event was written.
    expect(double.rows.orders[0].refundSettledMinor).toBe(TOTAL_MINOR);
    expect(double.rows.order_events.filter((row: any) => row.kind === "refund_settled")).toHaveLength(1);
  });

  it("still refuses when the append's claim misses", async () => {
    // The other shape a zero can mean: the row moved under the write. That is a refusal, not a
    // duplicate, and the transaction must not commit the raise without its event.
    const { tx, double } = install(
      orderRow({ total: 300, refundedMinor: TOTAL_MINOR, refundSettledMinor: null, refundStatus: "manual_pending" }),
    );
    // Another writer moves the committed figure right after this write's own update, so the claim
    // the append hands the writer names a row that is no longer there.
    const real = double.client.orders.updateMany.bind(double.client.orders);
    let writes = 0;
    double.client.orders.updateMany = jest.fn(async (args: any) => {
      const out = await real(args);
      writes += 1;
      if (writes === 1) double.rows.orders[0].refundedMinor = TOTAL_MINOR + 1;
      return out;
    });

    await expect(
      raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] }),
    ).rejects.toThrow(/could not take its refund event/);
  });
});

describe("a raise on a row whose record is ahead of the order's total", () => {
  const settled = (double: any) => double.rows.order_events.filter((row: any) => row.kind === "refund_settled");

  it("settles the refund and claims the figure the write left, not the order's total", async () => {
    // A decision recorded 400.00 on a 300.00 order, because that is what the provider actually paid,
    // and the provider then refunds the whole charge. The column needs nothing - the increment is
    // zero, which is what keeps the record from being taken down to the total - the marker needs all
    // of it, and the append's claim has to name 400.00, the figure the write left. Naming the total
    // made the claim miss on a paid order and the raise threw instead of settling it.
    const { tx, double } = install(
      orderRow({ total: 300, refundedMinor: 400_00, refundSettledMinor: null, refundStatus: "manual_pending" }),
    );

    const raised = await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });

    // The answer is the row's own figure, not the order's total: this is the ternary's right arm.
    expect(raised).toEqual({ ok: true, refundedTotal: 400_00 });
    expect(double.rows.orders[0].refundedMinor).toBe(400_00);
    expect(double.rows.orders[0].refundSettledMinor).toBe(TOTAL_MINOR);
    const events = settled(double);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ amountMinor: TOTAL_MINOR, full: true });
  });

  it("answers the record, not the total, when the column needs no raise", async () => {
    // The same shape with nothing left to move: the marker already stands at the total, so the raise
    // writes no marker and appends nothing, and the only thing it can still be asked is what the row
    // records. Answering the total here would report less refunded than the row says.
    const { tx, double } = install(
      orderRow({ total: 300, refundedMinor: 400_00, refundSettledMinor: TOTAL_MINOR, refundStatus: "refunded" }),
    );

    const raised = await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_1"] });

    expect(raised).toEqual({ ok: true, refundedTotal: 400_00 });
    expect(settled(double)).toHaveLength(0);
  });
  it("states the movement when the marker stands partway and the record is ahead", async () => {
    // The three figures on one row, all different: the record says 400.00, the order's total is
    // 300.00, and the marker has already counted 200.00 of it. This raise moves the last 100.00, so
    // the event names 100.00 - not the record, not the total, and not the zero the column's own
    // increment is. It is the only case in this family where the movement differs from both other
    // figures: with the marker at nothing the movement and the total coincide, and with the marker
    // at the total nothing is written, so a change that states either of those instead of the
    // movement passes there by coincidence and reds here.
    const { tx, double } = install(
      orderRow({ total: 300, refundedMinor: 400_00, refundSettledMinor: 200_00, refundStatus: "manual_pending" }),
    );

    const raised = await raiseRefundedMinorToTotal({ tx, orderId: "order-refund-1", totalMinor: TOTAL_MINOR, refundIds: ["re_4"] });

    expect(raised).toEqual({ ok: true, refundedTotal: 400_00 });
    expect(double.rows.orders[0].refundedMinor).toBe(400_00);
    expect(double.rows.orders[0].refundSettledMinor).toBe(TOTAL_MINOR);
    const events = settled(double);
    expect(events).toHaveLength(1);
    expect(events[0].data.amountMinor).toBe(100_00);
    // Named as the two figures it must not be, so the three-way distinction is an assertion rather
    // than a comment.
    expect(events[0].data.amountMinor).not.toBe(400_00);
    expect(events[0].data.amountMinor).not.toBe(TOTAL_MINOR);
    expect(events[0].data.full).toBe(true);
  });
});

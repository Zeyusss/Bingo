// The column can go down, so the log has to be able to say so.
//
// `orders.refundedMinor` is money committed, and five writers lower it: the shared release helper
// (the reopen and the chargeback close that cancels a hand refund), the settle's lost-chargeback
// arm, the decision's lost-chargeback close, the ordinary settle when the provider already settled
// part of the decision, and the chargeback close's abandoned arm. Until this cut none of them
// appended anything, and there was no kind that subtracted - so the fold's committed figure, which
// is the sum of `refund_committed` movements, could only climb while the column fell. Every reader
// of the fold then reported more committed than the row held, and a later decision capped against
// the log reserved against money already released.
//
// These cases drive the real writer over a real row store (`tests/helpers/prisma-double.ts`), so
// what they read back is what the writer produced and what the fold makes of it - not a number this
// file computed. The invariant each one holds is the one the cut exists for: fold the order's log
// and the committed figure it answers is the figure the row carries.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import prismaMock from "@packages/libs/prisma";
import { deriveOrderState } from "@packages/utils/order-state";
import { prismaDouble } from "../helpers/prisma-double";
import { releaseRefundedMinor } from "../../apps/order-service/src/utils/order-refund-record";

const ORDER_ID = "order-release-1";

const orderRow = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  total: 200,
  paymentMethod: "card",
  paymentIntentId: "pi_1",
  refundedMinor: 3_000,
  refundStatus: "manual_pending",
  refundSettledMinor: 0,
  refundSettledAt: null,
  refundSettledIds: null,
  refundSettledMovements: null,
  refundFailedIds: null,
  refundOwedMinor: 3_000,
  refundSettledBaseMinor: 0,
  ...over,
});

const SCHEMA = {
  orders: [
    "id", "stateVersion", "stateProjection", "lastEventAt", "shopId", "userId", "user", "products",
    "total", "status", "sessionId", "paymentIntentId", "deliveryStatus", "address", "paymentMethod",
    "couponCode", "discount", "shippingFee", "notes", "shippingAddressId", "shippingAddressSnapshot",
    "discountAmount", "createdAt", "updatedAt", "recoveryEmailSentAt", "recoveryEmailAttempts",
    "recoveryEmailLastAttemptAt", "checkoutExpiresAt", "deliveredAt", "deliveryConfirmedAt",
    "deliveryConfirmReminderSentAt", "deliveryDisputedAt", "deliveryDisputeNote", "items", "shop",
    "isDeleted", "deletedAt", "refundStatus", "refundUnattributedAt", "refundedMinor",
    "refundSettledMinor", "refundSettledAt", "refundSettledBaseMinor", "platformFeeMinor",
    "fundsHeldBy", "cashRemittedAt", "cashRemittedBy", "platformFeeRecordedAt",
    "needsReconciliationAt", "reconciliationReason", "reconciliationKind", "reconciliationClearedAt",
    "reconciliationClearedBy", "reconciliationClearedReason", "chargebackLostMinor",
    "chargebackLostAt", "chargebackDisputeId", "refundAttempts", "refundLastAttemptAt",
    "refundNotifiedAt", "refundNote", "refundOwedMinor", "sweepAttemptedAt", "refundSettledIds",
    "refundSettledMovements", "refundFailedIds", "paidIntentSeenAt", "notifyPendingAt", "notifiedAt",
    "notifyAttempts", "lastNotifyError", "notifyLeaseUntil", "notifyAbandonedAt", "lastPaymentError",
    "paymentFailureCount", "estimatedDeliveryAt", "estimatedDeliverySource", "fundsFrozenAt",
    "openCaseId", "releasedMinor", "releaseNumber", "releaseRefusedAt", "releaseRefusedReason",
    "releaseRefusedCaseId",
  ],
  order_events: ["id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"],
};

const install = (row: Record<string, any>, events: Record<string, any>[] = []) => {
  const double = prismaDouble(SCHEMA, { orders: [{ ...row }], order_events: events.map((e) => ({ ...e })) });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return {
    double,
    row: () => double.rowsOf<any>("orders")[0],
    log: () => double.rowsOf<any>("order_events"),
    folded: () => deriveOrderState(double.rowsOf<any>("order_events").map((e) => ({ ...e })) as any),
  };
};

// The release runs inside the caller's transaction, the way both real callers run it: the append is
// asserted on being in that same commit, and the writer refuses a client that is not one.
const release = (over: Record<string, any> = {}) =>
  (prismaMock as any).$transaction((tx: any) =>
    releaseRefundedMinor({
      tx,
      orderId: ORDER_ID,
      amountMinor: 3_000,
      discriminator: "case-decision:case-1:released",
      actorType: "admin",
      actorId: "admin-1",
      ...over,
    }),
  );

describe("the release says on the order's log what it took off", () => {
  it("appends the movement and leaves the fold's committed figure equal to the column", async () => {
    const { row, log, folded } = install(
      orderRow(),
      [
        {
          id: "ev-1",
          orderId: ORDER_ID,
          seq: 1,
          at: new Date("2026-12-20T10:00:00.000Z"),
          kind: "refund_committed",
          actorType: "admin",
          actorId: "admin-1",
          idempotencyKey: `refund_committed:${ORDER_ID}:case-decision:case-1:committed`,
          data: { amountMinor: 3_000 },
        },
      ],
    );

    const result = await release();
    expect(result).toEqual({ ok: true, refundedTotal: 0, movementMinor: -3_000 });

    // The column came off, and the log says so in the same commit.
    expect(row().refundedMinor).toBe(0);
    const released = log().find((event) => event.kind === "refund_released");
    expect(released).toEqual(
      expect.objectContaining({
        orderId: ORDER_ID,
        kind: "refund_released",
        actorType: "admin",
        actorId: "admin-1",
        idempotencyKey: `refund_released:${ORDER_ID}:case-decision:case-1:released`,
        data: { amountMinor: 3_000 },
      }),
    );

    // The invariant the cut exists for: the fold's committed figure is the column's.
    expect(folded()?.committedMinor).toBe(row().refundedMinor);
  });

  it("carries what actually came off, not what the caller asked for, when the floor holds part of it back", async () => {
    // 60.00 moved and the reservation is 100.00: a release of 50.00 may only take 40.00, because
    // the figure cannot go below money that moved. The event carries the 40.00 - an event carrying
    // the request would leave the fold 10.00 short of the column, which is the same defect in the
    // other direction.
    const { row, log, folded } = install(
      orderRow({ refundedMinor: 10_000, refundOwedMinor: 10_000, refundSettledMinor: 6_000 }),
      [
        {
          id: "ev-1",
          orderId: ORDER_ID,
          seq: 1,
          at: new Date("2026-12-20T10:00:00.000Z"),
          kind: "refund_committed",
          actorType: "admin",
          actorId: "admin-1",
          idempotencyKey: `refund_committed:${ORDER_ID}:case-decision:case-1:committed`,
          data: { amountMinor: 10_000 },
        },
      ],
    );

    const result = await release({ amountMinor: 5_000 });
    expect(result).toEqual({ ok: true, refundedTotal: 6_000, movementMinor: -4_000 });
    expect(row().refundedMinor).toBe(6_000);
    expect(log().find((event) => event.kind === "refund_released")?.data).toEqual({ amountMinor: 4_000 });
    // The fold says 10,000 committed less the 4,000 that came off; the column says 6,000. Equal.
    expect(folded()?.committedMinor).toBe(row().refundedMinor);
  });

  it("appends once when the same release runs twice, because the key names the decision", async () => {
    // The caller's transaction can be retried, and the reopen's release runs under the decision's
    // id rather than under the attempt's: a second run finds the row and moves nothing.
    const { row, log } = install(
      orderRow(),
      [
        {
          id: "ev-1",
          orderId: ORDER_ID,
          seq: 1,
          at: new Date("2026-12-20T10:00:00.000Z"),
          kind: "refund_committed",
          actorType: "admin",
          actorId: "admin-1",
          idempotencyKey: `refund_committed:${ORDER_ID}:case-decision:case-1:committed`,
          data: { amountMinor: 3_000 },
        },
      ],
    );

    await release();
    // The second call finds nothing to release, because the figure is already off the row.
    const second = await release();
    expect(second).toEqual({ ok: false, reason: "nothing_to_release", recordedMinor: 0 });
    expect(row().refundedMinor).toBe(0);
    expect(log().filter((event) => event.kind === "refund_released")).toHaveLength(1);
  });

  it("leaves the fold's figure unpriced when the log never priced a commitment", async () => {
    // Null is "no figure was priced", and a release cannot price one. Writing zero here would say
    // the order committed nothing, which is a different and stronger claim than the log makes.
    const { row, folded } = install(orderRow());

    const result = await release();
    expect(result).toEqual({ ok: true, refundedTotal: 0, movementMinor: -3_000 });
    expect(row().refundedMinor).toBe(0);
    expect(folded()?.committedMinor).toBeNull();
  });
});

// The retry wrapper around the refund write. `withRefundedMinor` opens a transaction,
// records the refunded figure and the caller's own write inside it, and re-runs the whole
// transaction when the database reports a lost race: on Mongo a guarded write that matched
// a stale snapshot is aborted at commit, which Prisma throws as P2034.
//
// These are the wrapper's close condition. A conflict on the first attempt is retried and
// the caller gets the second attempt's result. Exhaustion refuses with "conflict" and
// leaves the row where it was - which is also the case that proves the attempt's writes are
// discarded, because the conflict here arrives after the figure was written. A precondition
// refusal returns before anything is recorded.

jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import prismaMock from "@packages/libs/prisma";
import { prismaDouble } from "../helpers/prisma-double";
import { withRefundedMinor } from "../../apps/order-service/src/utils/order-refund-record";

const SCHEMA = {
  orders: [
    "id", "stateVersion", "lastEventAt", "shopId", "userId", "user", "products", "total", "status",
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
};

const ORDER_ID = "order-retry-1";
const TOTAL_MINOR = 30_000;

const orderRow = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  stateVersion: 0,
  total: 300,
  paymentMethod: "card",
  platformFeeMinor: 30_00,
  platformFeeRecordedAt: new Date("2026-11-01T00:00:00Z"),
  refundedMinor: null,
  refundStatus: "pending",
  refundUnattributedAt: null,
  refundSettledMinor: null,
  refundSettledAt: null,
  ...over,
});

const install = (row: Record<string, any>) => {
  const double = prismaDouble(SCHEMA, { orders: [row] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return double;
};

/** What a lost race looks like: Prisma reports the commit conflict as P2034. */
const conflict = () => Object.assign(new Error("write conflict"), { code: "P2034" });

describe("withRefundedMinor", () => {
  it("retries a lost race and gives the caller the second attempt's result", async () => {
    const db = install(orderRow());
    db.failNext("orders", "updateMany", conflict());
    const write = jest.fn(async () => "written");

    const outcome = await withRefundedMinor({
      orderId: ORDER_ID,
      amountMinor: 15_000,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
      write,
    });

    expect(outcome).toEqual({ ok: true, result: "written", refundedTotal: 15_000, overTotal: false });
    // The figure moved once, not twice: the first attempt's write was rolled back.
    expect(db.rows.orders[0].refundedMinor).toBe(15_000);
    expect(write).toHaveBeenCalledTimes(1);
    // Two attempts reached the write, which is what a retry looks like from the rows.
    const updates = db.calls.filter((call) => call.model === "orders" && call.op === "updateMany");
    expect(updates).toHaveLength(2);
  });

  it("refuses with conflict once the attempts run out, and leaves the row where it was", async () => {
    const db = install(orderRow());
    const write = jest.fn(async () => {
      // The conflict arrives after the refund figure was written inside the transaction,
      // so this case proves the attempt's writes are discarded rather than kept.
      throw conflict();
    });

    const outcome = await withRefundedMinor({
      orderId: ORDER_ID,
      amountMinor: 15_000,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
      write,
    });

    expect(outcome).toEqual({ ok: false, reason: "conflict", alreadyRefunded: 0, remaining: 0 });
    expect(write).toHaveBeenCalledTimes(3);
    expect(db.rows.orders[0].refundedMinor).toBeNull();
  });

  it("returns a precondition's refusal before anything is recorded", async () => {
    const db = install(orderRow());
    const write = jest.fn(async () => "written");
    const precondition = jest.fn(async () => ({
      reason: "nothing_left",
      message: "already refunded in full",
    }));

    const outcome = await withRefundedMinor({
      orderId: ORDER_ID,
      amountMinor: 15_000,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
      precondition,
      write,
    });

    expect(outcome).toEqual({
      ok: false,
      reason: "nothing_left",
      message: "already refunded in full",
      alreadyRefunded: 0,
      remaining: 0,
    });
    expect(write).not.toHaveBeenCalled();
    expect(db.rows.orders[0].refundedMinor).toBeNull();
    expect(db.calls.filter((call) => call.model === "orders" && call.op === "updateMany")).toHaveLength(0);
  });
});

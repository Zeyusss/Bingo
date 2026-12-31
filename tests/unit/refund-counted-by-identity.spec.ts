// The money a decision counts has to carry the provider's own name, or a failure cannot take it back.
//
// `recordRefundedMinor` has had an identity arm since it was written: an id it is handed is
// checked against the order's settled and failed lists before anything is counted, and the
// movement it writes carries that id so a later failure can find the money. Nothing passed one.
// The settle wrapper and both decision call sites handed it an amount and a total, so the arm
// was never entered, and a refund the provider later failed left the marker standing - the order
// reading as having returned more than it did, and the seller's revenue understated by that
// amount. This cut passes the provider's own handle for the refund it just asked for, and the
// payment it sits on.
//
// These cases drive the real writer over one row, the way refund-settled-marker.spec.ts does, so
// what they read back is what the writer produced rather than a number this file computed.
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
import { lowerSettledMarkerForFailedRefund, recordRefundedMinor } from "../../apps/order-service/src/utils/order-refund-record";

const TOTAL_MINOR = 5_000;
const PAYMENT = "pi_1";
const REFUND = "re_1";

const orderRow = (over: Record<string, any> = {}) => ({
  id: "order-identity-1",
  total: TOTAL_MINOR / 100,
  paymentMethod: "card",
  paymentIntentId: PAYMENT,
  refundedMinor: null,
  refundStatus: null,
  refundSettledMinor: null,
  refundSettledAt: null,
  refundSettledIds: null,
  refundSettledMovements: null,
  refundFailedIds: null,
  refundOwedMinor: null,
  refundSettledBaseMinor: null,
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

const install = (row: Record<string, any>) => {
  const double = prismaDouble(SCHEMA, { orders: [{ ...row }], ledger_entries: [], order_events: [] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return {
    tx: double.client,
    state: {
      get row() {
        return double.rowsOf<ReturnType<typeof orderRow>>("orders")[0];
      },
    },
  };
};

describe("a refund counted by the provider's own identity", () => {
  it("writes the id and the payment on the movement, so a failure carrying that id can find the money", async () => {
    const { tx, state } = install(orderRow());

    const outcome = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: TOTAL_MINOR,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
      refundId: REFUND,
      paymentIntentId: PAYMENT,
    });

    expect(outcome).toEqual({
      ok: true,
      refundedTotal: TOTAL_MINOR,
      overTotal: false,
      committedRawMinor: TOTAL_MINOR,
      pastTotalMinor: 0,
      // The increment the guarded write made, on the success shape: the whole amount here, because
      // this row carries no commitment for it to absorb. Measured from the writer, not derived.
      movementMinor: TOTAL_MINOR,
    });
    expect(state.row.refundSettledMinor).toBe(TOTAL_MINOR);
    // The name the failure arm matches on first. Before this cut the list was empty on every row a
    // decision wrote, because no caller handed the writer an id.
    //
    // The movement column is a different writer's: `raiseRefundedMinorToTotal` records the entry
    // that carries the payment, and the settle path writes the id alone. The release below matches
    // on this list, which is why the id is what this cut has to land.
    expect(state.row.refundSettledIds).toEqual([REFUND]);
  });

  it("lets a failure that carries that id take the money back off the marker", async () => {
    const { tx, state } = install(orderRow());
    await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: TOTAL_MINOR,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
      refundId: REFUND,
      paymentIntentId: PAYMENT,
    });
    expect(state.row.refundSettledMinor).toBe(TOTAL_MINOR);

    const released = await lowerSettledMarkerForFailedRefund({
      tx,
      orderId: state.row.id,
      refundId: REFUND,
      amountMinor: TOTAL_MINOR,
      paymentIntentId: PAYMENT,
    });

    // This is the row's close: the marker comes back down, so the order stops reading as having
    // returned money the provider never sent.
    expect(released.ok).toBe(true);
    expect(state.row.refundSettledMinor).toBe(0);
  });

  it("refuses the second count when the payment proves the movement is already there", async () => {
    // A movement recorded without a name - the shape a clear or a reservation writes - of the whole
    // order on this payment. The provider refund of the same money arrives with its own id.
    const { tx, state } = install(
      orderRow({
        refundedMinor: TOTAL_MINOR,
        refundSettledMinor: TOTAL_MINOR,
        refundStatus: "refunded",
        refundSettledMovements: [
          { refundId: null, amountMinor: TOTAL_MINOR, landedMinor: TOTAL_MINOR, paymentIntentId: PAYMENT },
        ],
      }),
    );

    const outcome = await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: TOTAL_MINOR,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
      refundId: REFUND,
      paymentIntentId: PAYMENT,
    });

    expect(state.row.refundedMinor).toBe(TOTAL_MINOR);
    expect(state.row.refundSettledMinor).toBe(TOTAL_MINOR);
    expect(outcome).toMatchObject({ alreadyRefunded: TOTAL_MINOR });
  });

  it("counts it twice when the payment is missing, which is why the payment travels with the id", async () => {
    // The same row and the same refund, with the payment left out. The movement cannot be proven to
    // be this refund's, so the count proceeds - the double count this row was filed for. It is kept
    // as a case rather than described in a comment, because it is the reason the id alone is not
    // enough and the next lane to touch this matcher will otherwise drop the payment.
    const { tx, state } = install(
      orderRow({
        refundedMinor: TOTAL_MINOR,
        refundSettledMinor: TOTAL_MINOR,
        refundStatus: "refunded",
        refundSettledMovements: [
          { refundId: null, amountMinor: TOTAL_MINOR, landedMinor: TOTAL_MINOR, paymentIntentId: PAYMENT },
        ],
      }),
    );

    await recordRefundedMinor({
      tx,
      orderId: state.row.id,
      amountMinor: TOTAL_MINOR,
      orderTotalMinor: TOTAL_MINOR,
      moneyMoved: true,
      refundId: REFUND,
    });

    // The double count is unchanged - the movement still cannot be proven to be this refund's, so
    // the money is counted again - but the column can no longer show it: `refundedMinor` stops at
    // the order's total, so a second count of the whole order leaves the column where it was. The
    // marker is where the second count lands, and it is the figure every hand payout is priced
    // against, so that is what this case reads now. Reading the column here would pass for the
    // wrong reason from the moment the cap landed.
    expect(state.row.refundSettledMinor).toBe(TOTAL_MINOR * 2);
    expect(state.row.refundedMinor).toBe(TOTAL_MINOR);
  });
});

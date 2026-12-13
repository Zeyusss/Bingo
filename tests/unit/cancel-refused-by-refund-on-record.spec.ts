// A cancel on an order that has already had money back, and no refund status to say so.
//
// Two live shapes, both driven on the running stack:
//
// - A partial refund that settled. Clone of ORD-1205's row: 500.00 EGP, `refundedMinor: 15000`,
//   `refundSettledMinor: 15000`, no refundStatus, deliveryStatus Ordered. The page offered Cancel
//   Order, the route answered 200, and it asked the provider for the order's whole total while
//   the row already recorded 150.00 back - a second refund on money the provider may already have
//   sent, under a key the provider's own refund may not carry.
// - A settled refund the columns do not price. Fixture ORD-9301981: 80.00 EGP, one amountless
//   `refund_settled` event, `refundedMinor` and `refundSettledMinor` empty. The cancel wrote
//   `refundStatus: "manual"` with the whole 80.00 owed by hand.
//
// The states this file pins, and what the row carries after each: settled partial, pending
// partial, refund only in the log, no refund at all. A route test alone would have passed on the
// old code, which answered 200 politely in the first, second-to-last and last of those - so each
// case asserts what was written as well as what was said. The control half (whether the page
// offers the button in the same states) is in buyer-cancel-gate.spec.tsx, because that file
// already holds "one rule, two readers" for this control.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    order_events: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      findMany: jest.fn().mockResolvedValue([]),
    },
    orders: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    shops: { findMany: jest.fn(), findUnique: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    order_cases: { findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  // The cancel claims the order and restocks in one transaction; the mock runs the callback
  // against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(client);
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

const mockJobLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => mockJobLogger }));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
    paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() },
  },
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

const mockProcessRefund = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: jest.fn(),
  refundStateAtProvider: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { cancelOrder } from "../../apps/order-service/src/controllers/order/orders";
import { CANCEL_REFUSED_BY_REFUND_ON_RECORD } from "../../apps/order-service/src/utils/order-cancel-refund-on-record";
import { orderTotalMinor } from "../../apps/order-service/src/utils/order-refund-record";

const mdb = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// A paid card order at 500.00 EGP with nothing refunded: the control.
const paidCardOrder = {
  id: ORDER_ID,
  userId: "buyer-1",
  isDeleted: false,
  status: "Paid",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1205",
  deliveryStatus: "Ordered",
  total: 500,
  refundedMinor: null,
  refundSettledMinor: null,
  refundStatus: null,
  shopId: "shop-1",
  stateVersion: 1,
  stateProjection: null,
  items: [{ productId: "p1", quantity: 1, price: 500 }],
};

// ORD-1205's row: 150.00 of the 500.00 has settled, and no status says so.
const settledPartial = {
  ...paidCardOrder,
  refundedMinor: 15000,
  refundSettledMinor: 15000,
};

// ORD-9301981: the refund is in the log and nowhere on the row.
const amountlessSettledEvent = {
  seq: 1,
  kind: "refund_settled",
  actorType: "admin",
  at: new Date("2026-11-20T10:00:00Z"),
  data: null,
};

const runCancel = async (order: any, opts: { events?: any[]; projection?: any } = {}) => {
  mdb.orders.findUnique.mockResolvedValue({ ...order, stateProjection: opts.projection ?? order.stateProjection ?? null });
  mdb.order_events.findMany.mockResolvedValue(opts.events ?? []);
  mdb.order_items.findMany.mockResolvedValue(order.items);
  mdb.orders.updateMany.mockResolvedValue({ count: 1 });
  mdb.orders.update.mockResolvedValue({});
  mdb.products.updateMany.mockResolvedValue({ count: 1 });
  mdb.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  mdb.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  mdb.coupon_redemptions.deleteMany.mockResolvedValue({ count: 0 });
  mdb.coupon_redemptions.findMany.mockResolvedValue([]);
  mdb.orders.count.mockResolvedValue(0);
  mdb.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.test" });
  mdb.notifications.create.mockResolvedValue({});
  mockProcessRefund.mockResolvedValue({ refunded: true, pending: false, message: "Refund issued." });

  const res = makeRes();
  await cancelOrder(
    { params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any,
    res,
    jest.fn(),
  );
  return res;
};

// The record write is where the money went wrong: `refundStatus` and the amounts, on a row that
// had already returned part of the payment.
const refundRecordWrites = () =>
  mdb.orders.updateMany.mock.calls
    .map((call: any[]) => call[0]?.data)
    .filter((data: any) => data && data.status === undefined && "refundStatus" in data);

describe("a cancel on an order that has already had money back", () => {
  beforeEach(() => jest.clearAllMocks());

  it("refuses a settled partial, and leaves the row as it was", async () => {
    const res = await runCancel(settledPartial);

    // The answer: the buyer is told the order already has a refund on it, rather than a 200 that
    // records a hand payout for the rest and asks the provider for the whole 500.00 again.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe(CANCEL_REFUSED_BY_REFUND_ON_RECORD);
    // The row: no refund status, no owed figure, and no provider refund attempted.
    expect(refundRecordWrites()).toHaveLength(0);
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("refuses a settled partial whose row still has the snapshot of the settlement", async () => {
    const res = await runCancel(
      { ...settledPartial, stateVersion: 2 },
      {
        projection: {
          version: 2,
          status: "Paid",
          deliveryStatus: "Ordered",
          moneyState: "partly_refunded",
          refundedMinor: 15000,
          paymentTerms: "prepaid",
          problemOpen: false,
          problemResolved: false,
          caseOpen: false,
          wasDelivered: false,
          unknownKinds: [],
        },
        events: [],
      },
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe(CANCEL_REFUSED_BY_REFUND_ON_RECORD);
    // The snapshot answered, so the log was not read.
    expect(mdb.order_events.findMany).not.toHaveBeenCalled();
    expect(refundRecordWrites()).toHaveLength(0);
  });

  it("refuses the amountless arm, where only the log says a refund settled", async () => {
    const res = await runCancel(
      { ...paidCardOrder, total: 80, items: [{ productId: "p1", quantity: 1, price: 80 }] },
      { events: [amountlessSettledEvent] },
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe(CANCEL_REFUSED_BY_REFUND_ON_RECORD);
    expect(refundRecordWrites()).toHaveLength(0);
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("refuses a pending partial before the log is ever read", async () => {
    const res = await runCancel({ ...settledPartial, refundStatus: "pending" });

    // The existing guard, not the one this cut adds: a row that records its refund in the column
    // is refused first, which is the state the page already hides the button on.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toContain("already being refunded");
    expect(refundRecordWrites()).toHaveLength(0);
    expect(mdb.order_events.findMany).not.toHaveBeenCalled();
  });

  it("still cancels an order with no refund on it at all", async () => {
    const res = await runCancel(paidCardOrder, {
      events: [{ seq: 1, kind: "receipt_confirmed", actorType: "buyer", at: new Date(), data: null }],
    });

    // The control, and the one case that fails if the predicate is inverted or widened to "any
    // order at all": the ordinary cancel goes through, and the row records the refund it queues.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockProcessRefund).toHaveBeenCalled();
    const write = refundRecordWrites()[0];
    expect(write.refundStatus).toBe("refunded");
    // The whole order is the commitment, priced by the function that owns the conversion.
    expect(write.refundedMinor).toBe(orderTotalMinor(paidCardOrder.total));
  });
});

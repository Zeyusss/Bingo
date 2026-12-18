// A cancel on an order whose own log has already ended it, while the status column still says Paid.
//
// Two answers to "is this order over" can disagree. `orders.status` is a projection the writers
// move on their own schedule, and the log is the record the rest of the product folds:
// `isCancellationEvent` counts five kinds (cancelled, completion_refused, order_closed, and two
// payload arms) and `wasCancelled` is what every screen reads. The route asked only the column.
// On a row that reads Paid over a cancelled log that is a second cancellation: the buyer event
// lands beside the first one, the units go back on the shelf twice, and on a cash order the
// cancel records a hand refund of money nobody collected - that arm writes `refundStatus
// "manual"`, `refundedMinor` and `refundOwedMinor` at the full total with nothing settled.
//
// The buyer's card decided from the same column, so it offered the button on that row too. The
// page case is in buyer-cancel-gate.spec.tsx; this file pins the door. The control is the third
// case: the same paid row with a log that has not ended must still cancel, or the guard has only
// learned to refuse everything.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "64b7f0f0f0f0f0f0f0f0f0f0": 1 }),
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
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  // The cancel claims the order and restocks in one transaction; the mock runs the callback
  // against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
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


// The writes that make a second cancellation worse than a wrong answer: a buyer event beside the
// one already in the log, and units going back on a shelf that already has them.
const cancelledEventsWritten = () =>
  mdb.order_events.create.mock.calls
    .map((call: any[]) => call[0]?.data)
    .filter((data: any) => data && data.kind === "cancelled");
const stockGivenBack = () =>
  mdb.products.updateMany.mock.calls
    .map((call: any[]) => call[0]?.data)
    .filter((data: any) => data && data.stock !== undefined);

const logEvent = (seq: number, kind: string, data: Record<string, any> = {}) => ({
  seq,
  kind,
  actorType: "buyer",
  at: new Date(`2026-12-0${seq + 1}T10:00:00Z`),
  data,
});

// ORD-1089's shape: the log is placed, settled, cancelled; the column never moved off Paid and
// no refund status says anything. The fold answers Cancelled.
const endedInLog = [
  logEvent(0, "order_placed"),
  logEvent(1, "payment_settled"),
  logEvent(2, "cancelled", { reason: "buyer" }),
];

describe("a cancel on an order its own log has already ended", () => {
  beforeEach(() => jest.clearAllMocks());

  it("refuses the row whose column says Paid and whose log says cancelled, and writes nothing", async () => {
    const res = await runCancel({ ...paidCardOrder, status: "Paid" }, { events: endedInLog });

    // The answer: the buyer is told the order is already cancelled rather than a 200 that appends
    // a second cancellation to a log that already has one.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0]?.[0]?.message).toBe("This order is already cancelled.");
    // The writes: no second buyer event, no stock moved, no refund recorded, no provider call.
    expect(cancelledEventsWritten()).toHaveLength(0);
    expect(stockGivenBack()).toHaveLength(0);
    expect(refundRecordWrites()).toHaveLength(0);
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });

  it("refuses a cash row on the same log, which is where the refusal saves money", async () => {
    // The cash shape: nothing was ever collected, so a cancel here records an obligation to hand
    // back cash that never arrived. The column reads Paid (COD is paid at the door) and the log
    // says cancelled, so the column alone cannot tell this apart from a live order.
    const cashEnded = {
      ...paidCardOrder,
      status: "Paid",
      paymentMethod: "Cash on Delivery",
      paymentIntentId: null,
    };
    const res = await runCancel(cashEnded, { events: endedInLog });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(refundRecordWrites()).toHaveLength(0);
    expect(cancelledEventsWritten()).toHaveLength(0);
    expect(stockGivenBack()).toHaveLength(0);
  });

  it("still cancels the control: a paid row whose log has not ended", async () => {
    // Without this the guard could pass both cases above by refusing every order. Same row, same
    // column, log without the cancellation: the buyer's cancel goes through and the event lands.
    const liveLog = [logEvent(0, "order_placed"), logEvent(1, "payment_settled")];
    const res = await runCancel({ ...paidCardOrder, status: "Paid" }, { events: liveLog });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(cancelledEventsWritten()).toHaveLength(1);
    expect(stockGivenBack().length).toBeGreaterThan(0);
  });
});

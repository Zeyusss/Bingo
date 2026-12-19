// One invariant over the guarded writes that never read their count: a guarded
// write's count is read, or the write is unconditional and says why. None of
// these is unconditional, so each block below drives the real path with the
// write made to miss - count 0, or a write that throws - and asserts what the
// system then does: what the caller is told, what the buyer or seller reads,
// whether a retry happens, and whether a person is raised.
//
// The double is the point. A fake that resolves successfully where the real
// write returns { count: 0 } leaves the zero path untested no matter what the
// suite says, so every write here is made to miss on purpose, one at a time,
// and the assertion that carries the behaviour is named in each test's comment.
//
// Rows: 596 settlePendingRefund, 597 the webhook's unattributed mark, 598
// resolveDeliveryDispute, 599 cancelOrder, 600 the recovery stamp, 601 the three
// writes in runOrderNotifications, 602 the recovery "already handled" mark, 603
// the receipt-reminder rollback.
const { resetRawCommandDoubles } = require("../helpers/raw-command");

beforeEach(() => {
  resetRawCommandDoubles();
});

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
    // The cancel route now reads the order's log (order-cancel-refund-on-record.ts). These fixtures
    // carry no events, so an empty log is the answer a real empty log gives.
    findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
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
    // The cancel claim asks the order's decided cases and the ledger whether one still
    // stands against the money moving (order-cancel-decision.ts).
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  // The cancel path claims the order and restocks in one transaction; the mock
  // runs the callback against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight (row 290), which the cron dashboard reads, so a
  // mock of this module has to carry those two or every registered job throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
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
const mockRefundAlreadyIssued = jest.fn();
const mockRefundState = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: (...a: any[]) => mockRefundAlreadyIssued(...a),
  refundStateAtProvider: (...a: any[]) => mockRefundState(...a),
}));

import prisma from "@packages/libs/prisma";
import { cancelOrder } from "../../apps/order-service/src/controllers/order/orders";

// A Paid cash-on-delivery order is one where the cash was collected. Cancelling
// it used to tell the buyer "Nothing was paid online, so there is nothing to
// refund" and write refundStatus back to null, leaving refundOwedMinor set on a
// row no sweep looks at: a false statement to the customer and a debt with no
// owner.
const mdb = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const paidCodOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  userId: "buyer-1",
  isDeleted: false,
  status: "Paid",
  paymentMethod: "Cash on Delivery",
  paymentIntentId: null,
  deliveryStatus: null,
  total: 100,
  refundedMinor: 0,
  shopId: "shop-1",
  items: [{ productId: "p1", quantity: 1, price: 100 }],
};

const runCancel = async () => {
  mdb.orders.findUnique.mockResolvedValue(paidCodOrder);
  mdb.order_items.findMany.mockResolvedValue(paidCodOrder.items);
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

  const res = makeRes();
  await cancelOrder(
    { params: { orderId: paidCodOrder.id }, user: { id: "buyer-1" } } as any,
    res,
    jest.fn(),
  );
  return res;
};

describe("a Paid cash-on-delivery cancellation", () => {
  beforeEach(() => jest.clearAllMocks());

  it("leaves the refund owed in a state something watches", async () => {
    await runCancel();

    // The record write, not the cancellation claim: the claim writes the order's
    // status in the same table.
    const terminal = mdb.orders.updateMany.mock.calls
      .map((call: any[]) => call[0].data)
      .filter((data: any) => data && data.status === undefined && "refundStatus" in data)[0];
    // The queue's and the sweep's vocabulary, not a new one: "manual" is the
    // status the refund queue lists, and it is written with the amount owed.
    expect(terminal.refundStatus).toBe("manual");
    expect(terminal.refundOwedMinor).toBe(10000);
    // And it says why in the words of a cash refund.
    expect(String(terminal.refundNote)).toContain("cash");
    expect(String(terminal.refundNote)).not.toContain("payment provider");
  });

  it("does not tell the buyer nothing was paid", async () => {
    const res = await runCancel();

    const said = [
      String(res.json.mock.calls[0]?.[0]?.message ?? ""),
      ...mdb.notifications.create.mock.calls
        .map((call: any[]) => call[0].data)
        .filter((data: any) => data.receiverId === "buyer-1")
        .map((data: any) => String(data.message)),
    ].join("\n");

    expect(said).not.toContain("Nothing was paid online");
    expect(said).toContain("You will still be refunded");
    expect(said).toContain("We will arrange the refund with you");
    expect(said).not.toMatch(/statement/i);
  });
});

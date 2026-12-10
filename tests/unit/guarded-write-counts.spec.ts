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
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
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
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  // The cancel path claims the order and restocks in one transaction. The callback is
  // handed a client of its own, so a write the product code makes on the module's client
  // while that transaction is open is recorded instead of landing in the same fake and
  // reading like a write inside the transaction.
  //
  // Record mode, and no `models` list, on purpose: this cut is wiring and its deliverable
  // is the census. The declarations come next, from what this records - an empty
  // `unmodelled` produced by an empty declaration would make the next cut a decoration.
  const double = require("../helpers/transaction-double").transactionDouble(client, { mode: "record" });
  client.$transaction = jest.fn(double.$transaction);
  (globalThis as any).__double = double;
  return { __esModule: true, default: double.root };
});

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  // The refund sweep records the status and the seller's reversal in one commit now; this
  // file counts guarded writes, not ledger rows.
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerForOrder: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  releaseDelayDaysForShop: jest.fn(async () => 7),
  ORDER_LEDGER_SELECT: {},
}));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387), so a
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

import cron from "node-cron";
import prismaMock from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { sendEmail } from "@packages/mail";
import { stripe, logger as sharedLogger } from "../../apps/order-service/src/controllers/order/shared";
import { transactionDouble } from "../helpers/transaction-double";
import { settlePendingRefund } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { runOrderNotifications } from "../../apps/order-service/src/jobs/order-notifications.job";
import {
  cancelOrder,
  createOrder,
  resolveDeliveryDispute,
} from "../../apps/order-service/src/controllers/order/orders";

const db = prismaMock as any;
const cache = redis as any;
const log = mockJobLogger;

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

/** The scheduled handler the job registered under `name`. */
const scheduledHandler = (name: string): (() => Promise<any>) => {
  const call = (cron.schedule as unknown as jest.Mock).mock.calls.find(
    ([, , options]: any[]) => options?.name === name,
  );
  if (!call) throw new Error(`no job registered as ${name}`);
  return call[1];
};

beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  cache.ttl.mockResolvedValue(60);
  (acquireCronLock as jest.Mock).mockResolvedValue(true);
  db.notifications.create.mockResolvedValue({});
  db.notifications.findFirst.mockResolvedValue(null);
  db.users.findFirst.mockResolvedValue({ id: "admin-1" });
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Zeyad", email: "z@example.com" });
  db.shops.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ sellerId: "seller-1", name: "shop" });
  db.products.findMany.mockResolvedValue([]);
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.order_items.findMany.mockResolvedValue([{ productId: "p1", quantity: 1 }]);
  db.abandoned_carts.upsert.mockResolvedValue({});
  db.abandoned_carts.findUnique.mockResolvedValue(null);
  mockProcessRefund.mockResolvedValue({ refunded: true, message: "ok" });
  mockRefundAlreadyIssued.mockResolvedValue("not-issued");
  mockRefundState.mockResolvedValue("none");
});

// ─── Row 596: settlePendingRefund ───────────────────────────────────────────

const refundOrder = (overrides: any = {}) => ({
  id: "order-1",
  userId: "buyer-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  total: 100,
  updatedAt: new Date(Date.now() - 20 * MINUTE),
  refundAttempts: null,
  refundLastAttemptAt: null,
  refundedMinor: 100_00,
  refundOwedMinor: 100_00,
  refundNote: null,
  ...overrides,
});

const settleDeps = (overrides: any = {}) => {
  const prisma: any = {
    orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn().mockResolvedValue({}) },
  };
  // The status write and the seller's reversal are one commit now, so the injected client
  // must be able to open a transaction - and the callback is handed a client of its own,
  // through the shared double, so a write that reaches this fixture while its transaction
  // is open is recorded rather than reading as a write inside it.
  const double = transactionDouble(prisma, { mode: "record" });
  prisma.$transaction = jest.fn(double.$transaction);
  // The client the callback is handed, for the identity assertion below: the double
  // proxies the fixture, so the writer receives a proxy rather than the fixture itself.
  prisma.__tx = double.tx;
  return {
    prisma,
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    refundStateAtProvider: jest.fn().mockResolvedValue("none"),
    processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "issued" }),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    ...overrides,
  };
};

describe("row 596: settlePendingRefund reads the count of the write that records the refund", () => {
  it("does not tell the buyer a refund was issued when the order was not the one that recorded it", async () => {
    // The assertion that carries the behaviour: no "Your refund was issued"
    // notification and a skipped state. The money moved at the provider; the row
    // this run wrote says nothing, so the buyer must not be told a refund it
    // cannot see on their order - and the run must not report success.
    const deps = settleDeps();
    deps.prisma.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.refundStatus === "refunded" ? { count: 0 } : { count: 1 },
    );

    const result = await settlePendingRefund(refundOrder(), deps);

    expect(result.state).toBe("skipped");
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("refundedMinor was not written and the buyer was not told"),
    );
  });

  it("still tells the buyer when the same write lands", async () => {
    const deps = settleDeps();
    const result = await settlePendingRefund(refundOrder(), deps);

    expect(result.state).toBe("refunded");
    expect(deps.prisma.notifications.create).toHaveBeenCalledTimes(1);
    expect(deps.prisma.notifications.create.mock.calls[0][0].data.title).toBe("Your refund was issued");
  });
});

describe("row 596, second half: the reconciled-refund log follows the same count", () => {
  // The branch where the provider already paid the refund out and only the status
  // write was lost. Its log is the only record that a provider-side refund was
  // reconciled, so it sits inside the count like the buyer's notice does.
  const reconciledDeps = () =>
    settleDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue("succeeded"),
    });

  it("does not log a reconciliation this run did not write", async () => {
    // The assertion that carries the behaviour: no "Reconciled refund" line, and
    // no buyer notice either - the row belongs to whoever moved it.
    const deps = reconciledDeps();
    deps.prisma.orders.updateMany.mockResolvedValue({ count: 0 });

    const result = await settlePendingRefund(refundOrder(), deps);

    expect(result.state).toBe("refunded");
    expect(deps.logger.info).not.toHaveBeenCalledWith(
      expect.stringContaining("Reconciled refund"),
    );
    expect(deps.prisma.notifications.create).not.toHaveBeenCalled();
  });

  it("logs it when the write landed", async () => {
    const deps = reconciledDeps();
    deps.prisma.orders.updateMany.mockResolvedValue({ count: 1 });

    await settlePendingRefund(refundOrder(), deps);

    expect(deps.logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Reconciled refund for order order-1"),
    );
    // The status and the seller's reversal are one commit, so the writer is handed the
    // transaction rather than the plain client.
    const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
    expect(writer.syncSellerLedgerInTransaction).toHaveBeenCalled();
    // The client the writer was handed is the transaction's, not the fixture: the double
    // proxies the fixture so a write escaping the transaction can be told apart from one
    // inside it. Asserting object identity with the fixture tested the proxy rather than
    // the intent, which is that the writer runs on the transaction.
    expect(writer.syncSellerLedgerInTransaction.mock.calls[0][1]).toBe(deps.prisma.__tx);
    expect(deps.prisma.notifications.create).toHaveBeenCalledTimes(1);
  });
});

// ─── Row 597: the webhook's unattributed mark ───────────────────────────────

const chargeRefund = async (charge: Record<string, any>) => {
  (stripe as any).webhooks.constructEvent.mockReturnValue({
    id: "evt_r1",
    type: "charge.refunded",
    data: { object: charge },
  });
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: Buffer.from("{}") } as any,
    res,
    next,
  );
  return { res, next };
};

const refundedOrderRow = {
  id: "o1",
  total: 250,
  status: "Paid",
  refundStatus: null,
  refundedMinor: 0,
  userId: "buyer-1",
  createdAt: new Date("2026-01-01"),
  shop: { sellerId: "seller-1" },
};

const noticeMessages = () =>
  db.notifications.create.mock.calls.map((call: any[]) => String(call[0].data.message));

describe("row 597: the webhook reads the count of the write that holds a case on the payment", () => {
  it("does not claim the payment is marked when no order took the mark", async () => {
    // A partial refund whose list cannot be read: the money is placed nowhere and
    // the mark is the only thing that would hold a case on it. The assertion that
    // carries the behaviour: the seller/admin notice does not say the orders are
    // marked and on hold, and the log names what is actually true.
    db.orders.findMany.mockResolvedValue([refundedOrderRow]);
    (stripe as any).charges.retrieve.mockRejectedValue(new Error("stripe down"));
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await chargeRefund({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 5000, currency: "egp" });

    const messages = noticeMessages();
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).not.toContain("so the orders are marked and every case on them is on hold");
      expect(message).toContain("could not be marked either");
    }
    expect((sharedLogger as any).error).toHaveBeenCalledWith(
      expect.stringContaining("could not be marked unattributed either"),
    );
  });

  it("still says the orders are marked when the mark lands", async () => {
    db.orders.findMany.mockResolvedValue([refundedOrderRow]);
    (stripe as any).charges.retrieve.mockRejectedValue(new Error("stripe down"));
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    await chargeRefund({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 5000, currency: "egp" });

    expect(noticeMessages()[0]).toContain("so the orders are marked and every case on them is on hold");
  });
});

// ─── Row 598: resolveDeliveryDispute ────────────────────────────────────────

const disputedOrder = {
  id: "o1",
  userId: "buyer-1",
  status: "Pending",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  deliveryStatus: "Delivered",
  deliveryDisputedAt: new Date(),
  total: 100,
  refundedMinor: 0,
  shop: { sellerId: "seller-1" },
};

const runDispute = async (order: any = disputedOrder) => {
  db.orders.findUnique.mockResolvedValue(order);
  const res = makeRes();
  const next = jest.fn();
  await resolveDeliveryDispute(
    { params: { orderId: "o1" }, body: { resolution: "cancel-refund" }, user: { id: "admin-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

describe("row 598: resolveDeliveryDispute acts when the refund record cannot be written", () => {
  beforeEach(() => {
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    db.orders.update.mockRejectedValue(new Error("write conflict"));
  });

  it("raises a person instead of only logging it", async () => {
    // The assertion that carries the behaviour: an admin notification exists
    // saying the refund is at the provider and the order does not say so. Before
    // the fix the failure was one log line and both notices still went out as
    // though the record existed.
    await runDispute();

    const adminNotice = db.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.title === "Order refund could not be recorded");
    expect(adminNotice).toBeDefined();
    expect(adminNotice.receiverId).toBe("admin-1");
    expect(adminNotice.message).toContain("a refund the provider has issued");
  });

  it("still tells the buyer and the seller, because the money did move", async () => {
    await runDispute();
    const receivers = db.notifications.create.mock.calls.map((call: any[]) => call[0].data.receiverId);
    expect(receivers).toContain("buyer-1");
    expect(receivers).toContain("seller-1");
  });

  it("raises nothing when the write lands", async () => {
    db.orders.update.mockResolvedValue({});
    await runDispute();

    const adminNotice = db.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.title === "Order refund could not be recorded");
    expect(adminNotice).toBeUndefined();
  });
});

// ─── Row 599: cancelOrder ───────────────────────────────────────────────────

const paidCardOrder = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  userId: "buyer-1",
  isDeleted: false,
  status: "Paid",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  deliveryStatus: null,
  total: 100,
  refundedMinor: 0,
  shopId: "shop-1",
};

const runCancel = async () => {
  db.orders.findUnique.mockResolvedValue(paidCardOrder);
  const res = makeRes();
  const next = jest.fn();
  await cancelOrder(
    { params: { orderId: paidCardOrder.id }, user: { id: "buyer-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

describe("row 599: cancelOrder acts when the refund record cannot be written", () => {
  beforeEach(() => {
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    db.orders.update.mockRejectedValue(new Error("write conflict"));
  });

  it("raises a person instead of only logging it", async () => {
    await runCancel();

    const adminNotice = db.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.title === "Order refund could not be recorded");
    expect(adminNotice).toBeDefined();
    expect(adminNotice.receiverId).toBe("admin-1");
  });

  it("still answers the buyer with the cancellation and its refund line", async () => {
    // The cancellation stands whatever the record write did: the goods are back
    // on the shelf and the provider has the refund. What the fix adds is the
    // record's repair, not a refusal.
    const { res } = await runCancel();
    expect(res.status).toHaveBeenCalledWith(200);
    // The words this path promises are the unrecorded arm's, not the refunded
    // one's: buyer-refund-copy.ts decides them on `unrecorded`, and this branch
    // is the case where that flag is set. Asserting "refunded" here pinned the
    // opposite of what the code says, which is the lie the arm exists to stop.
    const message = String(res.json.mock.calls[0][0].message);
    expect(message).toContain("has not been recorded");
    expect(message).not.toContain("was refunded");
  });

  it("raises nothing when the write lands", async () => {
    db.orders.update.mockResolvedValue({});
    await runCancel();

    const adminNotice = db.notifications.create.mock.calls
      .map((call: any[]) => call[0].data)
      .find((data: any) => data.title === "Order refund could not be recorded");
    expect(adminNotice).toBeUndefined();
  });
});

// ─── Rows 600 and 602: the recovery-email sweep ─────────────────────────────

const abandonedOrder = {
  id: "order-9",
  userId: "buyer-1",
  total: 10,
  paymentIntentId: null,
  recoveryEmailAttempts: 0,
  recoveryEmailLastAttemptAt: null,
  items: [{ productId: "p1", quantity: 1, price: 10 }],
  user: { id: "buyer-1", name: "Zeyad", email: "z@example.com" },
};

const recoveryJob = scheduledHandler("order-recovery-emails");

describe("row 600: the recovery stamp is read, not assumed", () => {
  it("says the cart can be emailed again when the stamp matched no row", async () => {
    // The assertion that carries the behaviour: the log names the consequence -
    // a second email about the same cart - instead of reporting the send as
    // finished work.
    db.orders.findMany.mockResolvedValue([abandonedOrder]);
    (sendEmail as jest.Mock).mockResolvedValue(true);
    db.orders.updateMany.mockImplementation(async (args: any) =>
      args?.data?.recoveryEmailSentAt ? { count: 0 } : { count: 1 },
    );

    await recoveryJob();

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("the order no longer exists, so there was nothing to stamp"),
    );
  });

  it("says the same thing when the stamp throws", async () => {
    db.orders.findMany.mockResolvedValue([abandonedOrder]);
    (sendEmail as jest.Mock).mockResolvedValue(true);
    db.orders.updateMany.mockImplementation(async (args: any) => {
      if (args?.data?.recoveryEmailSentAt) throw new Error("write conflict");
      return { count: 1 };
    });

    await recoveryJob();

    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("could not be stamped, so the next run may email the same cart again"),
    );
  });

  it("says nothing extra when the stamp lands", async () => {
    db.orders.findMany.mockResolvedValue([abandonedOrder]);
    (sendEmail as jest.Mock).mockResolvedValue(true);
    db.orders.updateMany.mockResolvedValue({ count: 1 });

    await recoveryJob();

    expect(log.error).not.toHaveBeenCalledWith(
      expect.stringContaining("could not be stamped"),
    );
  });
});

describe("row 602: the cart-reminder hand-off is read, not assumed", () => {
  it("distinguishes a mark this run wrote from one another run already wrote", async () => {
    // The two zero-ish outcomes are different: count 1 means this run stopped the
    // job looking at the order, count 0 means another run had. A miss that is a
    // failure is reported by the catch, not silently folded into the skip.
    db.orders.findMany.mockResolvedValue([abandonedOrder]);
    db.abandoned_carts.findUnique.mockResolvedValue({
      emailOptOut: false,
      emailSentAt: new Date(Date.now() - 60 * MINUTE),
    });
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await recoveryJob();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("another run had already marked the order handled"),
    );
  });
});

// ─── Row 601: runOrderNotifications ─────────────────────────────────────────

const notifyOrder = {
  id: "o1",
  sessionId: "sess-1",
  shopId: "shop-1",
  userId: "buyer-1",
  total: 100,
  discountAmount: 0,
  couponCode: null,
  shippingAddressSnapshot: { name: "Zeyad", street: "1 Nile St", city: "Cairo", country: "Egypt", zip: "11311" },
  paymentMethod: "Credit Card",
  notifyAttempts: 0,
  lastNotifyError: null,
  items: [{ productId: "p1", quantity: 1, price: 100, selectedOptions: {} }],
};

const notifyDeps = (updateMany: jest.Mock, sendOk = true) => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
  const deps = {
    prisma: {
      orders: {
        findMany: jest.fn().mockImplementation(async (args: any) =>
          args?.take ? [{ id: notifyOrder.id, sessionId: notifyOrder.sessionId }] : [notifyOrder],
        ),
        updateMany,
      },
      users: {
        findUnique: jest.fn().mockResolvedValue({ name: "Zeyad", email: "z@example.com" }),
        findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }),
      },
      shops: { findMany: jest.fn().mockResolvedValue([{ id: "shop-1", sellerId: "seller-1", name: "shop" }]) },
      products: { findMany: jest.fn().mockResolvedValue([{ id: "p1", title: "Mug" }]) },
      notifications: { create: jest.fn().mockResolvedValue({}) },
    },
    sendEmail: jest.fn().mockResolvedValue(sendOk),
    logger,
  };
  return deps;
};

describe("row 601: the three writes in runOrderNotifications read their counts", () => {
  it("says the confirmation is queued again when the notified stamp missed", async () => {
    // The assertion that carries the behaviour: the run says the row stays
    // queued, which is the second email to the same buyer, instead of counting
    // the order as marked.
    const updateMany = jest.fn().mockImplementation(async (args: any) =>
      args?.data?.notifiedAt ? { count: 0 } : { count: 1 },
    );
    const deps = notifyDeps(updateMany);

    const result = await runOrderNotifications(deps as any);

    expect(result.sent).toBe(1);
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("were not marked notified. Those stay queued and are mailed again"),
    );
  });

  it("does not give up on an order whose attempt counter did not move", async () => {
    // The assertion that carries the behaviour: no give-up notice is written. The
    // increment missed, so notifyAttempts is still below MAX_ATTEMPTS and
    // giveUp() would match nothing - and the order would be retried for ever.
    const updateMany = jest.fn().mockImplementation(async (args: any) =>
      args?.data?.notifyAttempts ? { count: 0 } : { count: 1 },
    );
    const deps = notifyDeps(updateMany, false);
    deps.prisma.orders.findMany.mockImplementation(async (args: any) =>
      args?.take
        ? [{ id: notifyOrder.id, sessionId: notifyOrder.sessionId }]
        : [{ ...notifyOrder, notifyAttempts: 4 }],
    );

    const result = await runOrderNotifications(deps as any);

    expect(result.exhausted).toBe(0);
    const gaveUp = deps.prisma.notifications.create.mock.calls.find(
      (call: any[]) => call[0].data.title === "Order confirmation could not be sent",
    );
    expect(gaveUp).toBeUndefined();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("will be retried past 5 attempts"),
    );
  });

  it("still gives up when the attempt counter moved on every order", async () => {
    const updateMany = jest.fn().mockImplementation(async (args: any) =>
      args?.data?.notifyAbandonedAt ? { count: 1 } : { count: 1 },
    );
    const deps = notifyDeps(updateMany, false);
    deps.prisma.orders.findMany.mockImplementation(async (args: any) =>
      args?.take
        ? [{ id: notifyOrder.id, sessionId: notifyOrder.sessionId }]
        : [{ ...notifyOrder, notifyAttempts: 4 }],
    );

    const result = await runOrderNotifications(deps as any);

    expect(result.exhausted).toBe(1);
    const gaveUp = deps.prisma.notifications.create.mock.calls.find(
      (call: any[]) => call[0].data.title === "Order confirmation could not be sent",
    );
    expect(gaveUp).toBeDefined();
  });
});

// ─── Row 603: the receipt-reminder rollback ─────────────────────────────────

const receiptJob = scheduledHandler("order-confirm-delivered");

const deliveredOrder = {
  id: "order-7",
  userId: "buyer-1",
  deliveredAt: new Date(Date.now() - 6 * DAY),
  deliveryConfirmReminderSentAt: null,
};

describe("row 603: the receipt reminder is stamped only after it is sent", () => {
  it("leaves the stamp off when the reminder never landed, so the next run sends it again", async () => {
    // The contract that replaced the rollback: a stamp is the promise that the
    // buyer was asked, so a send that failed may not write one. There is nothing
    // to roll back, and nothing is lost.
    db.orders.findMany.mockResolvedValue([deliveredOrder]);
    db.orders.updateMany.mockImplementation(async () => ({ count: 1 }));
    db.notifications.create.mockImplementation(async (args: any) => {
      if (args?.data?.title === "Did your order arrive?") throw new Error("notification write failed");
      return {};
    });

    await receiptJob();

    const stamps = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .filter((args: any) => args?.data && "deliveryConfirmReminderSentAt" in args.data);
    expect(stamps).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("nothing was stamped, so the next run sends it again"),
    );
  });

  it("stamps the reminder once it has landed", async () => {
    db.orders.findMany.mockResolvedValue([deliveredOrder]);
    db.orders.updateMany.mockResolvedValue({ count: 1 });
    db.notifications.create.mockResolvedValue({});

    await receiptJob();

    const stamp = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data && "deliveryConfirmReminderSentAt" in args.data);
    expect(stamp?.data.deliveryConfirmReminderSentAt).toBeInstanceOf(Date);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("Sent receipt reminder"));
  });
});

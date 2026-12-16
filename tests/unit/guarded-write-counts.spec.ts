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
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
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
  // The cancel path claims the order and restocks in one transaction; the mock
  // runs the callback against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(client);
  return { __esModule: true, default: client };
});

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
  // The refund sweep records the status and the seller's reversal in one commit now; this
  // file counts guarded writes, not ledger rows. Only the two writers the code reaches are
  // replaced: the balance readers, the delay, the select and syncSellerLedgerForOrder stay
  // real, so a case that starts depending on one hits the row store and throws instead of
  // reading a zero this file never chose.
  return {
    ...actual,
    syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
    syncSellerLedgerQuietly: jest.fn(async () => {}),
  };
});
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

// This one is still mostly replaced, and the reason is worth stating: the two jobs under
// test import this module for its Stripe client and its logger, while completeOrders,
// handlePaidOrderCannotComplete and tellBuyerAboutTheRefund are themselves the subjects of
// other suites. Replacing them scopes this file to the guarded write it counts. The two
// error classes stay real, so a case that asserts on one asserts on the class the code
// throws rather than on a lookalike.
jest.mock("../../apps/order-service/src/controllers/order/shared", () => {
  const actual = jest.requireActual("../../apps/order-service/src/controllers/order/shared");
  return {
    ...actual,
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
  };
});

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/stock-reservation");
  // Only the restock is replaced; the reservation window stays the module's own, so the
  // spec cannot drift from the number the code reads.
  return { ...actual, releaseReservation: jest.fn() };
});

const mockProcessRefund = jest.fn();
const mockRefundAlreadyIssued = jest.fn();
const mockRefundState = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/processRefund");
  // The three questions this file drives are replaced; the provider readers stay real so a
  // case that strays into one asks the (mocked) provider rather than a stubbed "none".
  return {
    ...actual,
    processRefund: (...a: any[]) => mockProcessRefund(...a),
    refundAlreadyIssued: (...a: any[]) => mockRefundAlreadyIssued(...a),
    refundStateAtProvider: (...a: any[]) => mockRefundState(...a),
  };
});

import cron from "node-cron";
import { prismaDouble } from "../helpers/prisma-double";
import prismaMock from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { sendEmail } from "@packages/mail";
import { stripe, logger as sharedLogger } from "../../apps/order-service/src/controllers/order/shared";
import { settlePendingRefund } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { runOrderNotifications } from "../../apps/order-service/src/jobs/order-notifications.job";
import { refundedSettledTitle } from "../../packages/utils/refund-copy";
import {
  cancelOrder,
  createOrder,
  resolveDeliveryDispute,
} from "../../apps/order-service/src/controllers/order/orders";

const cache = redis as any;
const log = mockJobLogger;

const SCHEMA = {
  orders: [
    "id", "stateVersion", "stateProjection", "lastEventAt", "shopId", "userId", "user", "products", "total", "status",
    // The column the buyer's notices now name the order by. This list is a copy of the
    // schema, so a read that selects a field missing here is rejected by the double and the
    // notice is swallowed by the try/catch around it - which reads as "no message was sent"
    // rather than "the double does not know the column".
    "orderNumber",
    "sessionId", "paymentIntentId", "deliveryStatus", "address", "paymentMethod", "couponCode",
    "discount", "shippingFee", "notes", "shippingAddressId", "shippingAddressSnapshot",
    "discountAmount", "createdAt", "updatedAt", "recoveryEmailSentAt", "recoveryEmailAttempts",
    "recoveryEmailLastAttemptAt", "recoveryEmailUnavailableAt", "checkoutExpiresAt", "deliveredAt", "deliveryConfirmedAt",
    "deliveryConfirmReminderSentAt", "deliveryConfirmReminderAttemptedAt", "deliveryDisputedAt", "deliveryDisputeNote", "items", "shop",
    "isDeleted", "deletedAt", "refundStatus", "refundUnattributedAt", "refundedMinor",
    "refundSettledMinor", "refundSettledAt", "refundSettledBaseMinor", "platformFeeMinor",
    // The list the marker's money is named in, and the tombstone beside it. The raise reads both
    // inside its transaction, so a double that does not know them rejects the read the way Prisma
    // would and the caller reads that rejection as "nothing settled".
    "refundSettledIds", "refundFailedIds",
    "fundsHeldBy", "cashRemittedAt", "cashRemittedBy", "platformFeeRecordedAt",
    "needsReconciliationAt", "reconciliationReason", "reconciliationKind",
    "reconciliationClearedAt", "reconciliationClearedBy", "reconciliationClearedReason",
    "chargebackLostMinor", "chargebackLostAt", "chargebackDisputeId", "refundAttempts",
    "refundLastAttemptAt", "refundNotifiedAt", "refundNote", "refundOwedMinor", "sweepAttemptedAt",
    "paidIntentSeenAt", "notifyPendingAt", "notifiedAt", "notifyAttempts", "lastNotifyError",
    "notifyLeaseUntil", "notifyAbandonedAt", "lastPaymentError", "paymentFailureCount",
    "estimatedDeliveryAt", "estimatedDeliverySource", "fundsFrozenAt", "openCaseId",
    "releasedMinor", "releaseNumber", "releaseRefusedAt", "releaseRefusedReason",
    "releaseRefusedCaseId"
  ],
  // The payment-level drift the webhook now stamps beside the orders: a collection the double does
  // not know is a rejected write, and the handler's try/catch turns that into "no notice sent"
  // rather than "the double is missing a table".
  payment_drifts: [
    "id", "paymentIntentId", "reason", "providerMinor", "recordedMinor", "stampedAt", "clearedAt",
    "clearedBy"
  ],
  users: [
    "id", "tokenVersion", "name", "email", "password", "phone", "role", "avatarId", "avatar",
    "avatarLastChanged", "createdAt", "updatedAt", "shopReviews", "productReviews", "images",
    "following", "orders", "cartItems", "wishlistItems", "abandonedCart", "isBlocked", "isDeleted",
    "deletedAt", "blockedAt", "blogComments", "blogLikes", "blogCommentReports",
    "reviewedBlogCommentReports"
  ],
  shops: [
    "id", "name", "slug", "bio", "category", "avatarId", "avatar", "coverBanner", "address",
    "opening_hours", "website", "socialLinks", "ratings", "reviews", "sellers", "sellerId",
    "createdAt", "updatedAt", "products", "images", "followers", "orders", "analytics",
    "isDeleted", "deletedAt"
  ],
  products: [
    "id", "title", "slug", "category", "subCategory", "short_description", "detailed_description",
    "images", "video_url", "tags", "brand", "colors", "sizes", "starting_date", "ending_date",
    "stock", "reservedStock", "sale_price", "regular_price", "ratings", "warranty",
    "custom_specifications", "custom_properties", "isDeleted", "cashOnDelivery", "discount_codes",
    "status", "deletedAt", "personalizationEnabled", "personalizationInstructions",
    "personalizationRequired", "createdAt", "updatedAt", "shopId", "Shop", "orderItems",
    "totalSales", "cartItems", "wishlistItems", "reviews", "returnWindowDays"
  ],
  order_items: [
    "id", "orderId", "productId", "quantity", "price", "selectedOptions", "personalizationData",
    "variantKey", "order", "product", "createdAt"
  ],
  abandoned_carts: [
    "id", "userId", "emailSentAt", "emailLeaseUntil", "emailCount", "emailOptOut", "createdAt",
    "updatedAt", "user"
  ],
  notifications: [
    "id", "creatorId", "receiverId", "redirect_link", "title", "message", "status", "createdAt",
    "updatedAt"
  ],
  order_cases: [
    "id", "orderId", "helpRequestId", "userId", "shopId", "status", "ownerAdminId", "type",
    "openedAt", "unlockReason", "adminRequestAt", "adminRequestDueAt", "decidedAt", "decidedBy",
    "autoDecidedAt", "decisionOutcome", "decisionAmountMinor", "decisionLines", "reasonCode",
    "refundStatus", "refundKey", "refundProvider", "refundReference", "refundError", "reopenedAt",
    "reopenedBy", "fundsFrozenAt", "fundsReleasedAt", "sweepAttemptedAt", "sweepAttempts",
    "sweepGaveUpAt", "escalatedAt", "escalatedReason", "escalationLeaseUntil", "sellerAnsweredAt",
    "sellerMessagedAt", "sweepGaveUpReason", "updatedAt"
  ],
  $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
  order_events: [
    "id", "orderId", "seq", "at", "kind", "actorType", "actorId", "idempotencyKey", "data"
  ],
  coupon_redemptions: [
    "id", "couponId", "userId", "orderId", "dedupeKey", "createdAt"
  ],
  coupon_user_usage: [
    "id", "couponId", "userId", "count", "createdAt", "updatedAt"
  ],
  discount_codes: [
    "id", "public_name", "discountType", "discountValue", "discountCode", "sellerId", "expiresAt",
    "maxUses", "perUserLimit", "usedCount", "createdAt", "updatedAt"
  ],
};

/** The rows every path here expects to exist, so a case only states what it changes. */
const defaultRows = () => ({
  orders: [],
  users: [
    { id: "buyer-1", name: "Zeyad", email: "z@example.com", role: "user" },
    { id: "admin-1", role: "admin", isDeleted: false, isBlocked: false, createdAt: "2024-01-01T00:00:00.000Z" },
  ],
  shops: [],
  products: [],
  order_items: [],
  abandoned_carts: [],
  notifications: [],
  coupon_redemptions: [],
  coupon_user_usage: [],
  discount_codes: [],
});

// The module client's own stubs, kept so a describe that installs the row-store
// double can be undone before the next one. The double replaces the models
// wholesale, and the next test's setup has nothing to configure without them.
const moduleStubs = { ...(prismaMock as any) };

/** Put the row-store double behind the module client for one describe. */
/**
 * The defaults a seeded order row carries because the column has them.
 *
 * `orders.stateVersion` is `Int @default(0)` and the order-event key is built from
 * it, so a row seeded without one makes the increment write NaN and the key
 * unreadable - a state the database cannot hold.
 */
const orderRowDefaults = (row: any) => ({ stateVersion: 0, lastEventAt: null, ...row });

const seedOrders = (seed: any) => ({
  ...seed,
  ...(seed.orders ? { orders: seed.orders.map(orderRowDefaults) } : {}),
});

const installRowStore = (seed: any = {}, options: { transaction?: boolean } = {}) => {
  const double = prismaDouble(SCHEMA, seedOrders({ ...defaultRows(), ...seed }), options);
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  return double;
};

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
  Object.assign(prismaMock as any, moduleStubs);
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue("OK");
  cache.ttl.mockResolvedValue(60);
  (acquireCronLock as jest.Mock).mockResolvedValue(true);
  // The module client's models are no longer configured here: every case that
  // drives them installs the row-store double for itself, and a case that needs a
  // row states it in the seed. The stubs the factory creates are only what the
  // module import resolves against before a describe installs its own.
  mockProcessRefund.mockResolvedValue({ refunded: true, message: "ok" });
  mockRefundAlreadyIssued.mockResolvedValue("not-issued");
  mockRefundState.mockResolvedValue({ state: "none", refundIds: [] });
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
  // The order row, not a queue of answers. Every count this function's caller
  // reads now comes from whether the write's own `where` matched the row, so a
  // case that wants a miss moves the row the way another writer would instead of
  // telling the fake what to answer.
  const db = prismaDouble(
    SCHEMA,
    seedOrders({
      orders: [
        {
          id: "order-1",
          userId: "buyer-1",
          status: "Cancelled",
          total: 100,
          refundStatus: "pending",
          refundAttempts: null,
          refundLastAttemptAt: null,
          refundedMinor: 100_00,
          refundOwedMinor: 100_00,
          refundSettledMinor: null,
          refundSettledBaseMinor: null,
          refundSettledAt: null,
          refundSettledIds: [],
          refundFailedIds: [],
          refundNote: null,
          chargebackLostAt: null,
          chargebackLostMinor: null,
        },
      ],
      users: [{ id: "admin-1", role: "admin", isDeleted: false, isBlocked: false, createdAt: "2024-01-01T00:00:00.000Z" }],
      notifications: [],
    }),
  );
  return {
    db,
    prisma: db.client,
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
    processRefund: jest.fn().mockResolvedValue({ refunded: true, message: "issued" }),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    ...overrides,
  };
};

describe("row 596: settlePendingRefund reads the count of the write that records the refund", () => {
  it("does not tell the buyer a refund was issued when another writer moved the order first", async () => {
    // The assertion that carries the behaviour: no "Your refund was issued"
    // notification and a skipped state. The money moved at the provider; the row
    // moved too, in the gap between the provider call and the write that records
    // it, so that write matches no row and this run recorded nothing.
    const deps = settleDeps();
    deps.processRefund.mockImplementation(async () => {
      // The concurrent writer: the order is off "pending" before this run writes.
      deps.db.setRows("orders", [{ ...deps.db.rows.orders[0], refundStatus: "refunded" }]);
      return { refunded: true, message: "issued" };
    });

    const result = await settlePendingRefund(refundOrder(), deps);

    expect(result.state).toBe("skipped");
    expect(deps.db.rows.notifications).toHaveLength(0);
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("refundedMinor was not written and the buyer was not told"),
    );
    // The guard's real job, and the only line here that can see it: the ledger sync after
    // the write does not run for a refund this run did not record. Without this assertion
    // the case is green with the guard deleted - processRefund moved the row, so the
    // updateMany matches nothing with or without the guard, the count reads 0 either way,
    // and only the call that follows the count tells the two apart.
    const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
    expect(writer.syncSellerLedgerInTransaction).not.toHaveBeenCalled();
  });

  it("still tells the buyer when the same write lands", async () => {
    const deps = settleDeps();
    const result = await settlePendingRefund(refundOrder(), deps);

    expect(result.state).toBe("refunded");
    const notices = deps.db.rows.notifications;
    expect(notices).toHaveLength(1);
    expect(notices[0].title).toBe(refundedSettledTitle());
    expect(notices[0].receiverId).toBe("buyer-1");
    expect(deps.db.rows.orders[0].refundStatus).toBe("refunded");
  });
});

describe("row 596, second half: the reconciled-refund log follows the same count", () => {
  // The branch where the provider already paid the refund out and only the status
  // write was lost. Its log is the only record that a provider-side refund was
  // reconciled, so it sits inside the count like the buyer's notice does.
  const reconciledDeps = () =>
    settleDeps({
      refundAlreadyIssued: jest.fn().mockResolvedValue("issued"),
      refundStateAtProvider: jest.fn().mockResolvedValue({ state: "succeeded", refundIds: [] }),
    });

  it("does not log a reconciliation this run did not write", async () => {
    // The assertion that carries the behaviour: no "Reconciled refund" line, and
    // no buyer notice either - the row belongs to whoever moved it. The row is
    // moved while the provider is being asked, which is the gap the write closes.
    const deps = reconciledDeps();
    deps.refundStateAtProvider.mockImplementation(async () => {
      deps.db.setRows("orders", [{ ...deps.db.rows.orders[0], refundStatus: "refunded" }]);
      return { state: "succeeded", refundIds: [] };
    });

    const result = await settlePendingRefund(refundOrder(), deps);

    // "pending", not "refunded": this run recorded nothing, and the answer follows the count.
    // Answering "refunded" here was the sentence that told the caller about a settlement this
    // run did not make, on the one arm whose write is the only proof it happened.
    expect(result.state).toBe("pending");
    expect(deps.logger.info).not.toHaveBeenCalledWith(
      expect.stringContaining("Reconciled refund"),
    );
    expect(deps.db.rows.notifications).toHaveLength(0);
  });

  it("pins the marker it read, so the entry cannot name a figure the row has left", async () => {
    // The identity this write records names the figure the marker holds after it, read inside the
    // transaction. The window the pin closes is between that read and the write - one statement
    // wide, which no double can interleave - so what is asserted is the guard itself: the write
    // carries the marker it read, and an increment landing in that window makes it miss instead of
    // recording an entry that names a figure the row has moved past.
    const deps = reconciledDeps();

    await settlePendingRefund(refundOrder(), deps);

    const writes = deps.db.calls.filter(
      (call: any) => call.model === "orders" && call.op === "updateMany" && call.args?.data?.refundStatus === "refunded",
    );
    expect(writes).toHaveLength(1);
    // This row has no marker at all, so the pin is the absent-field form rather than a number.
    expect(writes[0].args.where.OR).toEqual([
      { refundSettledMinor: null },
      { refundSettledMinor: { isSet: false } },
    ]);
    // The entry names the figure the write leaves, which is the figure the guard pinned plus the
    // increment it carries.
    expect(writes[0].args.data.refundSettledIds).toEqual({ push: ["order:order-1:10000"] });
  });

  it("logs it when the write landed", async () => {
    const deps = reconciledDeps();

    await settlePendingRefund(refundOrder(), deps);

    expect(deps.logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Reconciled refund for order order-1"),
    );
    // The status and the seller's reversal are one commit, so the writer is handed the
    // transaction rather than the plain client.
    const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
    expect(writer.syncSellerLedgerInTransaction).toHaveBeenCalled();
    // The writer is handed the transaction handle, not the root client: the status
    // write and the seller's reversal are one commit. The old fake opened its
    // "transaction" by handing itself back, so the old identity assertion could not
    // tell the two apart; this one fails if the writer is ever given the root client.
    expect(writer.syncSellerLedgerInTransaction.mock.calls[0][1]).not.toBe(deps.prisma);
    expect(deps.db.journal).toContain("begin");
    expect(deps.db.entries.some((e: any) => e.on === "tx" && e.model === "orders")).toBe(true);
    const notices = deps.db.rows.notifications;
    expect(notices).toHaveLength(1);
    expect(notices[0].title).toBe(refundedSettledTitle());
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

const refundedOrderSeed = (overrides: any = {}) => ({
  orders: [
    {
      ...refundedOrderRow,
      paymentIntentId: "pi_1",
      isDeleted: false,
      shop: { sellerId: "seller-1" },
      ...overrides,
    },
  ],
  order_cases: [],
});

const noticeMessages = (double: any) =>
  double.rows.notifications.map((row: any) => String(row.message));

describe("row 597: the webhook reads the count of the write that holds a case on the payment", () => {
  it("does not claim the payment is marked when no order took the mark", async () => {
    // The assertion that carries the behaviour: the seller/admin notice does not
    // say the orders are marked and on hold, and the log names what is actually
    // true. The miss here is the absent arm - no live order on the payment - and
    // the flip below is how this double produces it. The `isDeleted: false` in the
    // where is an unreachable guard: the only writer that sets orders.isDeleted
    // true (cleanupAbandonedOrders) requires the payment reference to be unset
    // first, so no order on a payment can be soft-deleted in the gap. It is kept
    // deliberately, to protect a future writer, not a race that exists today.
    // The drift stamp and the order fan-out are one transaction now, so the double has to model
    // one: the writer's claim is that the payment row and the order rows commit together.
    const double = installRowStore(refundedOrderSeed(), { transaction: true });
    (stripe as any).charges.retrieve.mockRejectedValue(new Error("stripe down"));
    const findOrders = (prismaMock as any).orders.findMany;
    let firstRead = true;
    (prismaMock as any).orders.findMany = jest.fn(async (args: any) => {
      const rows = await findOrders(args);
      if (firstRead) {
        firstRead = false;
        // Another request soft-deletes the order while this one is placing the money.
        double.setRows("orders", double.rows.orders.map((row: any) => ({ ...row, isDeleted: true })));
      }
      return rows;
    });

    await chargeRefund({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 5000, currency: "egp" });

    const messages = noticeMessages(double);
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(message).not.toContain("so the orders are marked and every case on them is on hold");
      expect(message).toContain("could not be marked either");
    }
    expect((sharedLogger as any).error).toHaveBeenCalledWith(
      expect.stringContaining("could not be marked unattributed either"),
    );
    // The mark wrote nothing: the row still carries no unattributed stamp.
    expect(double.rows.orders[0].refundUnattributedAt ?? null).toBeNull();
  });

  it("still says the orders are marked when the mark lands", async () => {
    // The drift stamp and the order fan-out are one transaction now, so the double has to model
    // one: the writer's claim is that the payment row and the order rows commit together.
    const double = installRowStore(refundedOrderSeed(), { transaction: true });
    (stripe as any).charges.retrieve.mockRejectedValue(new Error("stripe down"));

    await chargeRefund({ id: "ch_1", payment_intent: "pi_1", amount_refunded: 5000, currency: "egp" });

    expect(noticeMessages(double)[0]).toContain("so the orders are marked and every case on them is on hold");
    // The mark is on the row, which is what holds a case on the payment.
    expect(double.rows.orders[0].refundUnattributedAt).toBeInstanceOf(Date);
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

const runDispute = async (options: { failRecord?: boolean; overrides?: any } = {}) => {
  const double = installRowStore({
    orders: [{ ...disputedOrder, shop: { sellerId: "seller-1" }, ...(options.overrides ?? {}) }],
    shops: [{ id: "shop-1", sellerId: "seller-1", name: "shop" }],
  });
  // The refund record's write conflicts. Fault injection, not an answer: the row is
  // still there, and the write is the thing that fails. It is told apart from the
  // claim by its data: the claim writes the order's status in the same call, and the
  // record is the write that prices the refund without touching it.
  if (options.failRecord !== false) {
    double.failNext("orders", "updateMany", new Error("write conflict"), (args: any) => args?.data?.status === undefined);
  }
  const res = makeRes();
  const next = jest.fn();
  await resolveDeliveryDispute(
    { params: { orderId: "o1" }, body: { resolution: "cancel-refund" }, user: { id: "admin-1" } } as any,
    res,
    next,
  );
  return { res, next, double };
};

// A notice that was not written is the finding, not an absent assertion: `find()` returns
// undefined and every `expect(undefined.message)` below would either throw a TypeError naming
// the wrong thing or, worse, pass a negation. This throws with the receiver in the sentence.
const noticeFor = (double: any, receiverId: string) => {
  const row = double.rows.notifications.find((candidate: any) => candidate.receiverId === receiverId);
  if (!row) {
    throw new Error(`no notice was written to ${receiverId}, so there is nothing to read the words from`);
  }
  return row;
};

const noticesTo = (double: any) => ({
  buyer: noticeFor(double, "buyer-1"),
  seller: noticeFor(double, "seller-1"),
});

const adminRecordNotice = (double: any) =>
  double.rows.notifications.find((row: any) => row.title === "Order refund could not be recorded");

describe("row 598: resolveDeliveryDispute acts when the refund record cannot be written", () => {
  it("raises a person instead of only logging it", async () => {
    // The assertion that carries the behaviour: an admin notification exists
    // saying the refund is at the provider and the order does not say so. Before
    // the fix the failure was one log line and both notices still went out as
    // though the record existed.
    const { double } = await runDispute();

    const adminNotice = adminRecordNotice(double);
    expect(adminNotice).toBeDefined();
    expect(adminNotice.receiverId).toBe("admin-1");
    expect(adminNotice.message).toContain("a refund the provider has issued");
  });

  it("still tells the buyer and the seller, because the money did move", async () => {
    const { double } = await runDispute();
    const receivers = double.rows.notifications.map((row: any) => row.receiverId);
    expect(receivers).toContain("buyer-1");
    expect(receivers).toContain("seller-1");
    // Told, and told what happened: the sentence is chosen by the state this path
    // passes to disputeRefundClause, and nothing here read it before - the receivers
    // were checked and the words were not, so a state that said "refunded" about a
    // record that does not carry it stayed green. Both voices read the unrecorded
    // clause, and neither reads the refunded one.
    const { buyer: buyerNotice, seller: sellerNotice } = noticesTo(double);
    for (const notice of [buyerNotice, sellerNotice]) {
      expect(notice.message).toContain(
        "the refund has not been recorded on the order yet, so a person has to check it and record it",
      );
      expect(notice.message).not.toContain("the payment was refunded");
    }
    // The lead is the same sentence on both, and the buyer's own money is the subject
    // of theirs: the clause is spliced after it, so a notice that lost the lead would
    // still carry the clause and read as a fragment.
    expect(buyerNotice.message).toContain("the delivery dispute was resolved for the buyer");
  });

  it("raises nothing when the write lands", async () => {
    const { double } = await runDispute({ failRecord: false });

    expect(adminRecordNotice(double)).toBeUndefined();
    // The other arm of the same decision: the record landed, so the buyer reads the
    // refunded clause and not the unrecorded one. Without this the state could be
    // hard-coded and the case above would still pass.
    const { buyer: buyerNotice, seller: sellerNotice } = noticesTo(double);
    expect(buyerNotice.message).toContain("the payment was refunded; it");
    expect(buyerNotice.message).not.toContain("has not been recorded");
    // The voice, not just the phrase. Both voices share the words "the payment was refunded",
    // so a spec that stopped there could not tell them apart: the reviewer made the refunded
    // clause always take the buyer voice and every case here stayed green, with the seller
    // reading "appear on your statement". These two lines are what fails when that happens.
    expect(buyerNotice.message).toContain("to appear on your statement");
    expect(sellerNotice.message).toContain("to appear on the buyer's statement");
    expect(sellerNotice.message).not.toContain("to appear on your statement");
    expect(buyerNotice.message).not.toContain("the buyer's statement");
    // And the seller's sentence still has its lead. Dropping it leaves a message that starts
    // mid-clause and reads as a fragment, which is a mutation the shared-phrase assertions
    // above cannot see: the clause is still there, only the sentence it belonged to is gone.
    expect(sellerNotice.message).toContain("the delivery dispute was resolved for the buyer");
    expect(sellerNotice.message).toContain("The order is cancelled");
    // The row says what the notice would have said: the refund is recorded.
    expect(double.rows.orders[0].refundStatus).toBeTruthy();
    // And the append-only log has the event: the status is a projection of it, so a
    // case that only read the row would not notice a write that moved the column
    // without recording why.
    expect((double.rows.order_events ?? []).length).toBeGreaterThan(0);
  });

  // The other three states of the same decision. Each has its own fixture because
  // the state is the refund's answer, not a flag a case can set: a cash order never
  // reaches a provider, a pending refund carries the provider's acceptance, and a
  // refund the provider refused is the manual one. The words are the only place any
  // of that reaches a person, and no case read them before.
  it("tells both sides a cash refund is settled by hand, not that it was refunded", async () => {
    const { double } = await runDispute({
      failRecord: false,
      overrides: { paymentMethod: "Cash on Delivery", paymentIntentId: null },
    });
    const { buyer, seller } = noticesTo(double);
    for (const notice of [buyer, seller]) {
      expect(notice.message).toContain("the cash refund is settled by hand");
      // A buyer who paid at the door is not waiting on a card refund, and the
      // refunded arm would tell them a statement is coming.
      expect(notice.message).not.toContain("the payment was refunded");
    }
  });

  it("tells both sides a refund the provider accepted is settling, not failed", async () => {
    // "pending" with the provider's acceptance behind it. The owed arm here would
    // tell the seller the refund did not go through, which invites them to pay the
    // buyer again out of pocket on top of a refund that is already on its way.
    mockProcessRefund.mockResolvedValue({ refunded: false, pending: true, message: "settling" });
    const { double } = await runDispute({ failRecord: false });
    const { buyer, seller } = noticesTo(double);
    for (const notice of [buyer, seller]) {
      expect(notice.message).toContain(
        "the refund was accepted and is still settling with the payment provider",
      );
      expect(notice.message).not.toContain("the automatic refund did not go through");
    }
    // Same reason as the refunded arm: the sentence both voices share is not the sentence
    // that tells them apart.
    expect(buyer.message).toContain("to appear on your statement");
    expect(seller.message).toContain("to appear on the buyer's statement");
    expect(seller.message).not.toContain("to appear on your statement");
  });

  it("tells both sides a refund that did not go through is with a person", async () => {
    // The provider answered with neither a refund nor an acceptance: the manual
    // state, and the one where a person settles it. The buyer is told a person has
    // it; the seller is not told the payment was refunded.
    mockProcessRefund.mockResolvedValue({ refunded: false, message: "declined" });
    const { double } = await runDispute({ failRecord: false });
    const { buyer, seller } = noticesTo(double);
    for (const notice of [buyer, seller]) {
      expect(notice.message).toContain("the automatic refund did not go through");
      expect(notice.message).not.toContain("the payment was refunded");
    }
    // The promise is the one sentence written twice on purpose: the buyer's is its own
    // capitalised sentence, the seller's is a clause spliced after a "so". Swapping the two
    // branches of that arm is a mutation that every shared-phrase assertion above survives,
    // and these two lines are what catch it.
    expect(buyer.message).toContain(
      "You will still be refunded; our team has been told and will review it.",
    );
    expect(seller.message).toContain("its refund is still owed; our team has been told and will settle it");
    expect(seller.message).toContain("the delivery dispute was resolved for the buyer");
    expect(seller.message).not.toContain("You will still be refunded");
    expect(buyer.message).not.toContain("its refund is still owed");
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

const runCancel = async (options: { failRecord?: boolean } = {}) => {
  const double = installRowStore({
    orders: [{ ...paidCardOrder, shop: { sellerId: "seller-1" } }],
    shops: [{ id: "shop-1", sellerId: "seller-1", name: "shop" }],
  });
  // Same discrimination as the dispute case above: the claim writes the status, the
  // refund record does not, and the record is the write this block is about.
  if (options.failRecord !== false) {
    double.failNext("orders", "updateMany", new Error("write conflict"), (args: any) => args?.data?.status === undefined);
  }
  const res = makeRes();
  const next = jest.fn();
  await cancelOrder(
    { params: { orderId: paidCardOrder.id }, user: { id: "buyer-1" } } as any,
    res,
    next,
  );
  return { res, next, double };
};

describe("row 599: cancelOrder acts when the refund record cannot be written", () => {
  it("raises a person instead of only logging it", async () => {
    const { double } = await runCancel();

    const adminNotice = adminRecordNotice(double);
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
    const { double } = await runCancel({ failRecord: false });

    expect(adminRecordNotice(double)).toBeUndefined();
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

const recoveryRows = (overrides: any = {}) => {
  const row: any = {
    ...abandonedOrder,
    status: "abandoned",
    updatedAt: new Date(Date.now() - 2 * 60 * MINUTE),
    recoveryEmailSentAt: null,
    ...overrides,
  };
  // The attempt count is an optional column: an order that was never tried carries
  // no field at all, which is what the claim's filter matches. Seeding a 0 states
  // something the database never holds, and the claim then misses a row the real
  // one would have matched.
  delete row.recoveryEmailAttempts;
  return {
    orders: [row],
    abandoned_carts: [],
    products: [{ id: "p1", title: "Mug", status: "Active", stock: 1, isDeleted: false, images: [] }],
  };
};

describe("row 600: the recovery stamp is read, not assumed", () => {
  it("says the cart can be emailed again when the stamp matched no row", async () => {
    // The assertion that carries the behaviour: the log names the consequence -
    // a second email about the same cart - instead of reporting the send as
    // finished work. The order is gone by the time the stamp runs.
    const double = installRowStore(recoveryRows());
    (sendEmail as jest.Mock).mockImplementation(async () => {
      double.setRows("orders", []);
      return true;
    });

    await recoveryJob();

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining("the order no longer exists, so there was nothing to stamp"),
    );
  });

  it("says the same thing when the stamp throws", async () => {
    const double = installRowStore(recoveryRows());
    (sendEmail as jest.Mock).mockResolvedValue(true);
    // The stamp's own write conflicts. The claim before it still lands, so the
    // failure is the stamp and not the read.
    double.failNext(
      "orders",
      "updateMany",
      new Error("write conflict"),
      (args: any) => Boolean(args?.data && "recoveryEmailSentAt" in args.data),
    );

    await recoveryJob();

    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("could not be stamped, so the next run may email the same cart again"),
    );
    expect(double.rows.orders[0].recoveryEmailSentAt ?? null).toBeNull();
  });

  it("says nothing extra when the stamp lands", async () => {
    const double = installRowStore(recoveryRows());
    (sendEmail as jest.Mock).mockResolvedValue(true);

    await recoveryJob();

    expect(log.error).not.toHaveBeenCalledWith(
      expect.stringContaining("could not be stamped"),
    );
    // The send happened and this run wrote the stamp: the row alone would pass on
    // an order that already carried one, which is the state that keeps the order
    // out of the page and the send from happening at all.
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const stamps = double.entries.filter(
      (entry: any) =>
        entry.model === "orders" &&
        entry.op === "updateMany" &&
        entry.args?.data &&
        "recoveryEmailSentAt" in entry.args.data,
    );
    expect(stamps).toHaveLength(1);
    // On the row, which is what takes the order out of the next page.
    expect(double.rows.orders[0].recoveryEmailSentAt).toBeInstanceOf(Date);
  });
});

describe("row 602: the cart-reminder hand-off is read, not assumed", () => {
  it("distinguishes a mark this run wrote from one another run already wrote", async () => {
    // The two zero-ish outcomes are different: count 1 means this run stopped the
    // job looking at the order, count 0 means another run had. A miss that is a
    // failure is reported by the catch, not silently folded into the skip. The
    // other run marks the order between this run's read and its own mark.
    const double = installRowStore({
      ...recoveryRows(),
      abandoned_carts: [
        { userId: "buyer-1", emailOptOut: false, emailSentAt: new Date(Date.now() - 60 * MINUTE) },
      ],
    });
    const findCart = (prismaMock as any).abandoned_carts.findUnique;
    (prismaMock as any).abandoned_carts.findUnique = jest.fn(async (args: any) => {
      const cart = await findCart(args);
      double.setRows("orders", [{ ...double.rows.orders[0], recoveryEmailSentAt: new Date() }]);
      return cart;
    });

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

const notifyDeps = (seed: any = {}, sendOk = true) => {
  const double = prismaDouble(SCHEMA, {
    ...defaultRows(),
    orders: [
      {
        ...notifyOrder,
        status: "Paid",
        notifyPendingAt: new Date(Date.now() - MINUTE),
        notifiedAt: null,
        notifyAbandonedAt: null,
        refundStatus: null,
        notifyLeaseUntil: null,
        ...(seed.order ?? {}),
      },
    ],
    shops: [{ id: "shop-1", sellerId: "seller-1", name: "shop" }],
    products: [{ id: "p1", title: "Mug" }],
    ...(seed.rows ?? {}),
  });
  return {
    prisma: double.client,
    double,
    sendEmail: jest.fn().mockResolvedValue(sendOk),
    logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
  };
};

describe("row 601: the three writes in runOrderNotifications read their counts", () => {
  it("says the confirmation is queued again when the notified stamp missed", async () => {
    // The assertion that carries the behaviour: the run says the row stays
    // queued, which is the second email to the same buyer, instead of counting
    // the order as marked. The row is gone by the time the stamp runs - read,
    // mailed, then deleted - so the stamp matches nothing.
    const deps = notifyDeps();
    deps.sendEmail.mockImplementation(async () => {
      deps.double.setRows("orders", []);
      return true;
    });

    const result = await runOrderNotifications(deps as any);

    expect(result.sent).toBe(1);
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("were not marked notified. Those stay queued and are mailed again"),
    );
  });

  it("does not give up on an order whose attempt counter did not move", async () => {
    // The assertion that carries the behaviour: no give-up notice is written. The
    // counter write matched nothing, so notifyAttempts never reached the cap and
    // giveUp() would report a resend that never happened - and the order would be
    // retried for ever.
    const deps = notifyDeps({ order: { notifyAttempts: 4 } }, false);
    deps.sendEmail.mockImplementation(async () => {
      deps.double.setRows("orders", []);
      return false;
    });

    const result = await runOrderNotifications(deps as any);

    expect(result.exhausted).toBe(0);
    const gaveUp = deps.double.rows.notifications.find(
      (row: any) => row.title === "Order confirmation could not be sent",
    );
    expect(gaveUp).toBeUndefined();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("will be retried past 5 attempts"),
    );
  });

  it("still gives up when the attempt counter moved on every order", async () => {
    const deps = notifyDeps({ order: { notifyAttempts: 4 } }, false);

    const result = await runOrderNotifications(deps as any);

    expect(result.exhausted).toBe(1);
    const gaveUp = deps.double.rows.notifications.find(
      (row: any) => row.title === "Order confirmation could not be sent",
    );
    expect(gaveUp).toBeDefined();
    expect(gaveUp?.receiverId).toBe("admin-1");
    expect(deps.double.rows.orders[0].notifyAbandonedAt).toBeTruthy();
  });
});

// ─── Row 603: the receipt-reminder rollback ─────────────────────────────────

const receiptJob = scheduledHandler("order-confirm-delivered");

const deliveredOrder = {
  id: "order-7",
  userId: "buyer-1",
  deliveredAt: new Date(Date.now() - 6 * DAY),
  deliveryConfirmReminderSentAt: null,
  deliveryConfirmReminderAttemptedAt: null,
};

describe("row 603: the receipt reminder is stamped only after it is sent", () => {
  const receiptRows = (overrides: any = {}) => ({
    orders: [
      {
        ...deliveredOrder,
        paymentMethod: "Cash on Delivery",
        status: "Pending",
        deliveryStatus: "Delivered",
        deliveryDisputedAt: null,
        notifiedAt: new Date(Date.now() - 7 * DAY),
        refundStatus: null,
        ...overrides,
      },
    ],
  });

  it("leaves the stamp off when the reminder never landed, so the next run sends it again", async () => {
    // The contract that replaced the rollback: a stamp is the promise that the
    // buyer was asked, so a send that failed may not write one. There is nothing
    // to roll back, and nothing is lost. The notice write throws, which is the
    // send that did not land.
    const double = installRowStore(receiptRows());
    const create = (prismaMock as any).notifications.create;
    (prismaMock as any).notifications.create = jest.fn(async (args: any) => {
      if (args?.data?.title === "Did your order arrive?") throw new Error("notification write failed");
      return create(args);
    });

    await receiptJob();

    const stamps = double.entries.filter(
      (entry: any) =>
        entry.model === "orders" &&
        entry.op === "updateMany" &&
        entry.args?.data &&
        "deliveryConfirmReminderSentAt" in entry.args.data,
    );
    expect(stamps).toEqual([]);
    expect(double.rows.orders[0].deliveryConfirmReminderSentAt).toBeNull();
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("nothing was stamped, so the next run sends it again"),
    );
  });

  it("stamps the reminder once it has landed", async () => {
    const double = installRowStore(receiptRows());

    await receiptJob();

    const stamp = double.entries.find(
      (entry: any) =>
        entry.model === "orders" &&
        entry.op === "updateMany" &&
        entry.args?.data &&
        "deliveryConfirmReminderSentAt" in entry.args.data,
    );
    expect((stamp as any)?.args.data.deliveryConfirmReminderSentAt).toBeInstanceOf(Date);
    // On the row, not only in the call: the stamp is what the next run reads.
    expect(double.rows.orders[0].deliveryConfirmReminderSentAt).toBeInstanceOf(Date);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("Sent receipt reminder"));
  });
});

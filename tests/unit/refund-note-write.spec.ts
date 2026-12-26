// Row 634: closes it. When a refund retry throws, the job writes the provider's
// answer onto the order as a note. That write was `.catch(() => {})` with its count
// unread, so a note that never landed - the write threw, or the order had already
// left "pending" - left no trace anywhere. The retry is still counted and the order
// still stays pending either way; what this pins is that each outcome is said.
// Evidence the row is the one this closes: the swallow was the only handling of
// that write, at the catch of settlePendingRefund, and #804 named 634 only to put
// it out of scope.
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
  // The cancel path claims the order and restocks in one transaction; the mock
  // runs the callback against the same client so the calls stay inspectable.
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
  return { __esModule: true, default: client };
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


import { settlePendingRefund } from "../../apps/order-service/src/jobs/order-lifecycle.job";

// The refusal's hand-over: the one write in this path that names a status. A throw with no marker no
// longer writes a note at all - it marks the row unverified through the transition, whose own case is
// in reconcile-refunds.spec.ts.
const isNoteWrite = (arg: any) => arg?.data?.refundStatus === "manual";

const run = async (noteWrite: () => Promise<any>) => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
  const deps: any = {
    refundAlreadyIssued: jest.fn().mockResolvedValue("not-issued"),
    refundStateAtProvider: jest.fn().mockResolvedValue({ state: "none", refundIds: [] }),
    // The provider answered and refused the send. That is the arm this file is about: an answer
    // carries a hand-over, and the hand-over is the write whose failure used to vanish.
    processRefund: jest.fn().mockRejectedValue(
      Object.assign(new Error("Stripe answered refund failed for order order-1; the money was not returned."), {
        providerRefusal: "failed",
      }),
    ),
    prisma: {
      orders: {
        updateMany: jest.fn(async (arg: any) => (isNoteWrite(arg) ? noteWrite() : { count: 1 })),
      },
      users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
      notifications: { create: jest.fn().mockResolvedValue({}), findFirst: jest.fn().mockResolvedValue(null) },
    },
    logger,
  };
  const result = await settlePendingRefund(
    {
      id: "order-1",
      userId: "buyer-1",
      status: "Cancelled",
      paymentMethod: "Card",
      paymentIntentId: "pi_1",
      total: 100,
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      refundAttempts: 1,
      refundLastAttemptAt: null,
      refundStatus: "pending",
      refundedMinor: 0,
      refundOwedMinor: 10000,
      refundNote: null,
    } as any,
    deps,
  );
  return { result, logger, deps };
};

describe("the refused refund's hand-over write is not swallowed", () => {
  beforeEach(() => jest.clearAllMocks());

  it("says so when the write throws, and the order stays where it was", async () => {
    const { result, logger } = await run(async () => {
      throw new Error("mongo down");
    });
    // The row did not move, so nothing may claim it did: the next pass asks the same question and
    // gets the same answer, and the log line is what tells a person the hand-over never landed.
    expect(result.state).toBe("pending");
    const lines = logger.error.mock.calls.map((c: any[]) => String(c[0]));
    expect(
      lines.some((l: string) => l.includes("manual hand-over could not be written") && l.includes("mongo down")),
    ).toBe(true);
  });

  it("says so when the write matches nothing because the order left pending", async () => {
    const { result, logger } = await run(async () => ({ count: 0 }));
    expect(result.state).toBe("pending");
    const lines = logger.warning.mock.calls.map((c: any[]) => String(c[0]));
    expect(lines.some((l: string) => l.includes("no longer refundStatus") && l.includes("order-1"))).toBe(true);
  });

  it("hands the row to a person when the write lands, and tells the buyer", async () => {
    const { result, logger, deps } = await run(async () => ({ count: 1 }));
    expect(result.state).toBe("manual");
    const all = [...logger.warning.mock.calls, ...logger.error.mock.calls].map((c: any[]) => String(c[0]));
    expect(
      all.some((l: string) => l.includes("hand-over could not be written") || l.includes("no longer refundStatus")),
    ).toBe(false);
    expect(deps.prisma.notifications.create).toHaveBeenCalledTimes(1);
  });
});

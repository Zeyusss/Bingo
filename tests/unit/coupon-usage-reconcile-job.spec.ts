// The reconcile job heals the coupon counter drift, and a run that stops on its
// own ceiling writes nothing while still recording success. These tests pin that
// stop to an admin notification, and pin the dedupe so an hourly job does not
// fill the dashboard with the same line.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
  },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));

jest.mock("@packages/libs/ratings/standing-reviews", () => ({
  refreshRatingsForOrder: jest.fn(),
}));

const mockJobLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockJobLogger,
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import prismaMock from "@packages/libs/prisma";
import { runCouponUsageReconcile } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import {
  COUPON_RECONCILE_ALERT_TITLE,
  alertCouponReconcileStopped,
} from "../../apps/order-service/src/jobs/lifecycle-alerts";
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
const cleanResult = { checked: 5, differing: 0, fixed: 0, wouldFix: 0, unwritable: 0, danglingRows: 0 };

describe("runCouponUsageReconcile", () => {
  it("tells the admin when the run stops on its ceiling", async () => {
    const alert = jest.fn().mockResolvedValue(undefined);
    const reconcile = jest.fn().mockResolvedValue({
      ...cleanResult,
      differing: 57,
      stopped: "57 coupons differ, more than the 50 a run may rewrite",
    });

    await runCouponUsageReconcile({ prisma: asPrismaClient({}), logger, reconcile: reconcile as any, alert });

    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toContain("57 coupons differ");
    expect(alert.mock.calls[0][0]).toContain("--max-fixes");
  });

  it("reports progress instead of an alert when it wrote its slice", async () => {
    // `stopped` is set on exactly the runs that do write when the backlog is over
    // the ceiling, so the stuck alert has to be the run that wrote nothing.
    const alert = jest.fn();
    const reconcile = jest.fn().mockResolvedValue({
      ...cleanResult,
      differing: 57,
      fixed: 50,
      stopped: "57 coupons differ, more than the 50 a run may rewrite; this run rewrites the first 50 and the rest wait for the next",
    });

    await runCouponUsageReconcile({ prisma: asPrismaClient({}), logger, reconcile: reconcile as any, alert });

    expect(alert).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("fixed 50 of the 57 coupons that differ"));
    // No "left" figure: `differing` includes coupons this job can never write.
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining("the rest wait for the next run"));
  });

  it("says nothing when the run wrote everything it found", async () => {
    const alert = jest.fn();
    const reconcile = jest.fn().mockResolvedValue({ ...cleanResult, differing: 2, fixed: 2 });

    const result = await runCouponUsageReconcile({ prisma: asPrismaClient({}), logger, reconcile: reconcile as any, alert });

    expect(alert).not.toHaveBeenCalled();
    expect(result.fixed).toBe(2);
  });
});

describe("alertCouponReconcileStopped", () => {
  beforeEach(() => jest.clearAllMocks());

  it("creates one notification for the admin", async () => {
    (prismaMock as any).users.findFirst.mockResolvedValue({ id: "admin-1" });
    (prismaMock as any).notifications.findFirst.mockResolvedValue(null);
    (prismaMock as any).notifications.create.mockResolvedValue({ id: "note-1" });

    await alertCouponReconcileStopped(prismaMock as any, logger, "the run stopped");

    expect((prismaMock as any).notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: COUPON_RECONCILE_ALERT_TITLE,
        message: "the run stopped",
        receiverId: "admin-1",
      }),
    });
  });

  it("does not repeat itself within the hour", async () => {
    (prismaMock as any).users.findFirst.mockResolvedValue({ id: "admin-1" });
    (prismaMock as any).notifications.findFirst.mockResolvedValue({ id: "note-0" });

    await alertCouponReconcileStopped(prismaMock as any, logger, "the run stopped again");

    expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
  });

  it("stays quiet when there is no admin to tell", async () => {
    (prismaMock as any).users.findFirst.mockResolvedValue(null);

    await alertCouponReconcileStopped(prismaMock as any, logger, "the run stopped");

    expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
  });
});

// Row 228: the stop alert used to be skipped with no trace when there was no
// admin account, which is the one case where nobody would ever notice.
describe("alertCouponReconcileStopped with no admin account", () => {
  beforeEach(() => jest.clearAllMocks());

  it("logs the alert it could not write, and writes nothing", async () => {
    (prismaMock as any).users.findFirst.mockResolvedValue(null);

    await expect(alertCouponReconcileStopped(prismaMock as any, logger, "the run stopped")).resolves.toBeUndefined();

    expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
    // The alert logs through the logger it is given, not the module's: that is
    // what lets the e2e flow pass its own recorder and read the line back.
    expect(logger.warning).toHaveBeenCalledWith(
      expect.stringContaining(`${COUPON_RECONCILE_ALERT_TITLE} was not written`),
    );
  });
});

// Both reconcile alerts used to reach for the module's own client and logger, so
// the only way to exercise them was to import order-lifecycle.job.ts - and that
// module constructs a PrismaClient at import time, which is why the e2e flow
// could not call them without opening a second connection pool in a money test.
// They take the client and the logger as arguments now, and these pin that they
// use what they are given rather than the module's.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findFirst: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
  },
}));

// The job module schedules the crons at import, and a schedule left armed keeps
// the process alive after the run: without this the five tests pass and jest
// then waits, which on a CI step with a timeout is a red build with nothing
// wrong in the code under test. The coupon spec mocks it for the same reason.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

// The job module builds a Stripe client at import; this spec is about the alert
// path, so the client is stood in for the same way the coupon spec stands it in.
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

import prismaMock from "@packages/libs/prisma";
import {
  alertCouponReconcileStopped,
  alertStockReconcileStopped,
  COUPON_RECONCILE_ALERT_TITLE,
  STOCK_RECONCILE_ALERT_TITLE,
} from "../../apps/order-service/src/jobs/lifecycle-alerts";
import { runCouponUsageReconcile } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { asPrismaClient } from "../helpers/interactive-transaction-fixture";

const client = () => ({
  users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }), findMany: jest.fn().mockResolvedValue([]) },
  notifications: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
});
const log = () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() });

beforeEach(() => {
  jest.clearAllMocks();
});

it("writes the coupon alert through the client it was given", async () => {
  const db = client();
  await alertCouponReconcileStopped(db, log(), "the run stopped");

  expect(db.notifications.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      title: COUPON_RECONCILE_ALERT_TITLE,
      message: "the run stopped",
      receiverId: "admin-1",
    }),
  });
  expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
});

it("writes the stock alert through the client it was given", async () => {
  const db = client();
  await alertStockReconcileStopped(db, log(), "the run stopped");

  expect(db.users.findFirst).toHaveBeenCalled();
  expect(db.notifications.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ title: STOCK_RECONCILE_ALERT_TITLE, message: "the run stopped" }),
  });
  expect((prismaMock as any).users.findFirst).not.toHaveBeenCalled();
  expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
});

it("still stays quiet when the same title was written within the hour", async () => {
  const db = client();
  db.notifications.findFirst.mockResolvedValue({ id: "n1" });
  await alertCouponReconcileStopped(db, log(), "the run stopped again");

  expect(db.notifications.create).not.toHaveBeenCalled();
});

it("logs through the logger it was given", async () => {
  const db = client();
  const l = log();
  await alertCouponReconcileStopped(db, l, "the run stopped");

  expect(l.info).toHaveBeenCalledWith(expect.stringContaining(COUPON_RECONCILE_ALERT_TITLE));
});

// The job's own fallback is the path the move exists for, and it was unpinned:
// replacing the alert with a no-op, or pointing it at the module client, left
// every other test green. So this one omits the alert argument entirely, hands
// the job a client, and reads the notification row the real alert wrote through
// that client.
it("writes the admin notification through the job's own alert path when it is given no alert", async () => {
  const db = client();
  const reconcile = jest.fn().mockResolvedValue({
    checked: 4,
    differing: 3,
    fixed: 0,
    wouldFix: 0,
    unwritable: 0,
    danglingRows: 0,
    stopped: "3 coupons differ in total, more than the 0 a run may rewrite",
  });

  await runCouponUsageReconcile({ prisma: asPrismaClient(db), logger: log(), reconcile });

  expect(db.notifications.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      title: COUPON_RECONCILE_ALERT_TITLE,
      receiverId: "admin-1",
      message: expect.stringContaining("stopped without writing"),
    }),
  });
  // The module client must not be touched: the alert resolves its admin through
  // the client the job was given.
  expect((prismaMock as any).notifications.create).not.toHaveBeenCalled();
  expect((prismaMock as any).users.findFirst).not.toHaveBeenCalled();
});

// The stock alert resolved its recipient with a bare findFirst({ role: 'admin' })
// while the coupon alert ten lines away used the shared rule. Three shapes of one
// decision in one file: ordered-with-flags (the coupon alert), unordered-with-no-
// flags (this one), and the digest path that was already right.
describe("the stock alert's recipient", () => {
  const withAdmins = (list: any[]) => {
    const db = client();
    db.users.findFirst = jest.fn(async ({ orderBy }: any) =>
      [...list].sort((a, b) =>
        orderBy?.[0]?.createdAt === "asc"
          ? (a.createdAt?.getTime?.() ?? 0) - (b.createdAt?.getTime?.() ?? 0)
          : 0,
      )[0] ?? null,
    ) as any;
    db.users.findMany = jest.fn(async () => list) as any;
    return db;
  };
  const admin = (id: string, createdAt: string, flags: any = {}) => ({ id, createdAt: new Date(createdAt), ...flags });

  it("skips a soft-deleted admin that is the oldest, and tells the live one", async () => {
    const db = withAdmins([
      admin("admin-deleted", "2024-01-01T00:00:00Z", { isDeleted: true, isBlocked: false }),
      admin("admin-live", "2026-01-01T00:00:00Z", { isDeleted: false, isBlocked: false }),
    ]);

    await alertStockReconcileStopped(db, log(), "the run stopped");

    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ title: STOCK_RECONCILE_ALERT_TITLE, receiverId: "admin-live" }),
    });
  });

  it("skips a blocked admin that is the oldest, for the same reason", async () => {
    const db = withAdmins([
      admin("admin-blocked", "2024-01-01T00:00:00Z", { isDeleted: false, isBlocked: true }),
      admin("admin-live", "2026-01-01T00:00:00Z", { isDeleted: false, isBlocked: false }),
    ]);

    await alertStockReconcileStopped(db, log(), "the run stopped");

    expect(db.notifications.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ title: STOCK_RECONCILE_ALERT_TITLE, receiverId: "admin-live" }),
    });
  });

  it("says so in the log when there is no live admin, instead of going quietly nowhere", async () => {
    const db = withAdmins([admin("admin-deleted", "2024-01-01T00:00:00Z", { isDeleted: true })]);
    const l = log();

    await alertStockReconcileStopped(db, l, "the run stopped");

    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(l.warning).toHaveBeenCalledWith(expect.stringContaining("no admin account exists"));
  });
});

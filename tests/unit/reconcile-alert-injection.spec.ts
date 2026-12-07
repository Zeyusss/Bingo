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

import prismaMock from "@packages/libs/prisma";
import {
  alertCouponReconcileStopped,
  alertStockReconcileStopped,
  COUPON_RECONCILE_ALERT_TITLE,
  STOCK_RECONCILE_ALERT_TITLE,
} from "../../apps/order-service/src/jobs/lifecycle-alerts";

const client = () => ({
  users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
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

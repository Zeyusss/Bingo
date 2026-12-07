// Row 603. The reminder used to be stamped before it was sent, and the stamp was
// put back if the send failed. A rollback that failed itself left the stamp in
// place, so no later run sent the reminder and the day-7 sweep confirmed the
// order with the buyer never asked. This drives the real job with a double that
// keeps the one field the two runs disagree about, and asserts the reminder
// survives a send that failed.
//
// What it does NOT claim: the day-7 arm still confirms an order whether or not
// the buyer was ever asked (`receiptSweepWhere` does not read the stamp), so a
// store that is down continuously past day seven still produces the unasked
// confirmation. That is filed separately.
jest.mock("@packages/libs/lifecycle", () => ({ scheduleJob: (_n: string, _c: string, fn: any) => fn }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn() }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn().mockResolvedValue(true) }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn() },
    users: { findFirst: jest.fn().mockResolvedValue({ id: "admin-1" }) },
    notifications: { create: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({ unsubscribeUrlFor: jest.fn(() => "u") }));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({ refreshRatingsForOrder: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/stripe/client", () => ({ stripeClientOptions: () => ({}) }));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import prisma from "@packages/libs/prisma";
import { confirmDeliveredReceiptsJob } from "../../apps/order-service/src/jobs/order-lifecycle.job";

process.env.STRIPE_SECRET_KEY = "sk_test_receipt_retry";

const db = prisma as any;
const DAY = 24 * 60 * 60 * 1000;
const orderId = "order-1";

// The one field the two runs disagree about, held by the double the way the
// database holds it: only a write that succeeded moves it.
let stamp: Date | null = null;

const page = () => [
  {
    id: orderId,
    userId: "buyer-1",
    deliveredAt: new Date(Date.now() - 5 * DAY),
    deliveryConfirmReminderSentAt: stamp,
  },
];

const reminderSent = () =>
  db.notifications.create.mock.calls.some(
    (call: any[]) => call[0].data?.title === "Did your order arrive?",
  );

beforeEach(() => {
  jest.clearAllMocks();
  stamp = null;
  db.orders.findMany.mockImplementation(async () => page());
  db.orders.updateMany.mockImplementation(async (arg: any) => {
    if (arg.data && "deliveryConfirmReminderSentAt" in arg.data) {
      // The rollback (a null stamp) is the write that fails in this scenario:
      // that is the night the stamp stayed on and the buyer was never asked.
      if (arg.data.deliveryConfirmReminderSentAt === null) {
        throw new Error("mongo down");
      }
      stamp = arg.data.deliveryConfirmReminderSentAt;
    }
    return { count: 1 };
  });
});

describe("a receipt reminder whose send fails", () => {
  it("is sent again on the next run instead of being lost to a stamp that stayed", async () => {
    // Run one: the store is down. Nothing may be stamped, because a stamp is the
    // promise that the buyer was asked.
    db.notifications.create.mockRejectedValue(new Error("notification store down"));
    await confirmDeliveredReceiptsJob();

    expect(reminderSent()).toBe(true); // it was attempted
    expect(stamp).toBeNull(); // and it was not recorded as delivered

    // Run two, an hour later, with the store back up.
    db.notifications.create.mockReset();
    db.notifications.create.mockResolvedValue({});
    await confirmDeliveredReceiptsJob();

    expect(reminderSent()).toBe(true);
    expect(stamp).toBeInstanceOf(Date);
  });
});

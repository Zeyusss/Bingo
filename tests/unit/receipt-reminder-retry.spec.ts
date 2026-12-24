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
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn().mockResolvedValue(true) }));
// The job claims its reminder-failure notice in Redis now, so the module graph carries a real
// ioredis client unless one is stood in for. It retries a refused connection with backoff, which
// does not fail the spec - it hangs it, and the hang reads as a slow suite rather than as a
// missing double.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn().mockResolvedValue("OK"), get: jest.fn(), del: jest.fn() },
}));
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
const mockLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockLogger,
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
import { confirmDeliveredReceiptsJob as scheduledReceiptJob } from "../../apps/order-service/src/jobs/order-lifecycle.job";

// `@packages/libs/lifecycle` is mocked above, so `scheduleJob` returns the body it was handed and
// this export is that body at runtime - the cases below call it and pass. Its *type* is the real
// `scheduleJob`'s return, which is a scheduled task rather than a function, so the callable shape
// is asserted here at the boundary instead of being inferred from a mock TypeScript cannot see.
const confirmDeliveredReceiptsJob = scheduledReceiptJob as unknown as () => Promise<void>;

process.env.STRIPE_SECRET_KEY = "sk_test_receipt_retry";

const db = prisma as any;
const DAY = 24 * 60 * 60 * 1000;
const orderId = "order-1";

// The one field the two runs disagree about, held by the double the way the
// database holds it: only a write that succeeded moves it.
let stamp: Date | null = null;
// Set by a case that wants the stamp claim to match nothing.
let loseStamp = false;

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
  loseStamp = false;
  db.orders.findMany.mockImplementation(async () => page());
  db.orders.updateMany.mockImplementation(async (arg: any) => {
    if (arg.data && "deliveryConfirmReminderSentAt" in arg.data) {
      // The stamp is only written after a send that landed, so a failed send
      // leaves nothing to roll back; run one asserts the stamp stays null.
      // `loseStamp` models the claim matching nothing - the field was already set -
      // and not a store that stamped, because the guard is `AND: [unset(...)]`.
      if (loseStamp) return { count: 0 };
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

  it("says so when the reminder lands and the stamp was already taken", async () => {
    // The other mistake this ordering accepts: two runs reach the same order, both
    // send, one stamps and the other's claim matches nothing. The duplicate is the
    // smaller harm, but the accepted cost used to leave no trace at all.
    db.notifications.create.mockResolvedValue({});
    loseStamp = true;

    await confirmDeliveredReceiptsJob();

    expect(reminderSent()).toBe(true);
    expect(stamp).toBeNull(); // this run's claim wrote nothing
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.stringContaining(
        "was sent but the stamp was already taken, so the buyer may have been reminded twice",
      ),
    );

    // Run two, in the state the store is actually left in: the other run stamped
    // the order in the same window, so this run's gate sees the stamp and sends
    // nothing. The duplicate is behind us, not ahead.
    loseStamp = false;
    stamp = new Date();
    db.notifications.create.mockClear();
    await confirmDeliveredReceiptsJob();

    expect(reminderSent()).toBe(false);
  });
});

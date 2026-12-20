// Row 359: a failed seller notification was never retried.
//
// The notice and the stamp are one transaction, so a failed notification leaves
// sellerNotifiedAt empty instead of claiming a notice that never went out. Honest
// - and then nothing read the empty stamp, so a seller who was never told was
// never told. This is the sweep that acts on it, and these cases pin the two
// things that make it work: it finds the requests nobody told the seller about,
// and it leaves alone the ones already stamped.
jest.mock("@packages/libs/lifecycle", () => ({
  scheduleJob: () => ({}),
}));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => true) }));
jest.mock("@packages/libs/job-runs", () => ({ recordJobRun: jest.fn(async () => {}),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387),
  // so a mock of this module has to carry these two or every registered job
  // throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    success: jest.fn(),
    debug: jest.fn(),
  }),
}));
jest.mock("@packages/libs/prisma", () => {
  // A transaction client that is not the outer one: a write moved outside the
  // transaction has to be visible as a difference, not pass silently.
  const tx = {
    notifications: { create: jest.fn() },
    help_requests: { update: jest.fn() },
  };
  const prisma: any = {
    help_requests: { findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
    shops: { findUnique: jest.fn() },
    notifications: { create: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  // The reopen clears the marker its own decision left, so every factory that stubs this module
  // needs the member or the call is `undefined` at runtime and the suite passes for the wrong reason.
  clearDecidedMarker: jest.fn(async () => {}),
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));
jest.mock("../../apps/order-service/src/utils/reconciliation-queue", () => ({
  escalateReconciliation: jest.fn(async () => ({ settled: [], escalated: [] })),
}));

import prisma from "@packages/libs/prisma";
import {
  retryHelpRequestNotifications,
} from "../../apps/order-service/src/jobs/case-sweep.job";
import {
  HELP_NOTIFY_RETRY_AFTER_MS,
  HELP_NOTIFY_WINDOW_MS,
  claimableHelpRequestWhere,
  unnotifiedHelpRequestWhere,
} from "../../apps/order-service/src/utils/help-request-notify";

const db = prisma as any;
const tx = db.__tx;

const request = {
  id: "help-1",
  orderId: "order-1",
  shopId: "shop-1",
  type: "damaged",
  message: "The mug arrived with a crack down the side.",
  userId: "buyer-1",
};

const now = new Date("2026-12-06T15:00:00Z");

beforeEach(() => {
  jest.clearAllMocks();
  // The claim is a write only one sweep can win; these cases assume this one did.
  db.help_requests.updateMany.mockResolvedValue({ count: 1 });
});

beforeEach(() => {
  jest.clearAllMocks();
  db.help_requests.findMany.mockResolvedValue([request]);
  db.shops.findUnique.mockResolvedValue({ sellerId: "seller-1" });
  tx.notifications.create.mockResolvedValue({ id: "n-1" });
  tx.help_requests.update.mockResolvedValue({ ...request, sellerNotifiedAt: now });
});

describe("the shape of the retry query", () => {
  it("matches a stamp that was never written, not just a null one", () => {
    // On Mongo an unwritten optional field is absent. A plain
    // `sellerNotifiedAt: null` matches none of those rows, so the sweep would
    // run forever and find nothing - which is how a sweep ships dead.
    const where: any = unnotifiedHelpRequestWhere(now);
    expect(where.AND).toHaveLength(3);
    expect(where.AND[0].OR).toEqual([
      { sellerNotifiedAt: null },
      { sellerNotifiedAt: { isSet: false } },
    ]);
    // The other two absent-or-null arms: a request nobody can be told about, and
    // one whose case is already open. Both are answers, not pending work.
    expect(where.AND[1].OR).toEqual([
      { sellerNotifyAbandonedAt: null },
      { sellerNotifyAbandonedAt: { isSet: false } },
    ]);
    expect(where.AND[2].OR).toEqual([
      { caseOpenedAt: null },
      { caseOpenedAt: { isSet: false } },
    ]);
  });

  it("does not reach back past the window the notice promises", () => {
    // The notice asks for an answer within 48 hours. Past that the buyer can
    // already open a case, so telling the seller now is a promise the product
    // cannot keep - and an ancient row indistinguishable from a fresh failure is
    // what turned a few retries into a starved queue.
    const where: any = unnotifiedHelpRequestWhere(now);
    expect(where.createdAt.gte).toEqual(new Date(now.getTime() - HELP_NOTIFY_WINDOW_MS));
  });

  it("only picks up requests older than the retry age, so it does not race the first attempt", () => {
    const where: any = unnotifiedHelpRequestWhere(now);
    expect(where.createdAt.lte).toEqual(new Date(now.getTime() - HELP_NOTIFY_RETRY_AFTER_MS));
  });

  it("asks for the oldest first, so nothing starves behind a busy queue", async () => {
    await retryHelpRequestNotifications(now);
    const args = db.help_requests.findMany.mock.calls[0][0];
    expect(args.orderBy).toEqual({ createdAt: "asc" });
    expect(args.take).toBeGreaterThan(0);
  });
});

describe("a request the seller was never told about", () => {
  it("gets the notice on the next sweep, and is stamped", async () => {
    const result = await retryHelpRequestNotifications(now);

    expect(result.notified).toEqual(["help-1"]);
    expect(tx.notifications.create).toHaveBeenCalledTimes(1);
    const data = tx.notifications.create.mock.calls[0][0].data;
    expect(data.receiverId).toBe("seller-1");
    expect(data.message).toMatch(/crack down the side/);
    expect(tx.help_requests.update.mock.calls[0][0].data.sellerNotifiedAt).toBeInstanceOf(Date);
    // Both writes through the transaction client, neither on the outer one.
    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(db.help_requests.update).not.toHaveBeenCalled();
  });

  it("leaves a request alone once it is stamped", async () => {
    // The stamp is what takes a request out of the query; a stamped row simply
    // never comes back from the read.
    db.help_requests.findMany.mockResolvedValue([]);
    const result = await retryHelpRequestNotifications(now);

    expect(result.notified).toEqual([]);
    expect(tx.notifications.create).not.toHaveBeenCalled();
  });

  it("writes the no-seller answer down, so the request stops coming back", async () => {
    // The starvation this fixes: nothing was written for a shop with no seller,
    // so the same rows were selected on every run. Twenty-five of them held the
    // whole batch and every request created after them was never notified.
    db.shops.findUnique.mockResolvedValue(null);
    const result = await retryHelpRequestNotifications(now);

    expect(result.noSeller).toEqual(["help-1"]);
    expect(tx.notifications.create).not.toHaveBeenCalled();
    // No notice, but a terminal answer: the row leaves the read for good, and the
    // claim is cleared in the same write.
    expect(db.help_requests.update).toHaveBeenCalledWith({
      where: { id: "help-1" },
      data: { sellerNotifyAbandonedAt: expect.any(Date), sellerNotifyLeaseUntil: null },
    });
    // It is not a notice: sellerNotifiedAt stays unwritten, so nothing can read
    // this row as "the seller was told".
    expect(db.help_requests.update.mock.calls[0][0].data.sellerNotifiedAt).toBeUndefined();
  });

  it("leaves a request unstamped when the write fails, and carries on with the rest", async () => {
    db.help_requests.findMany.mockResolvedValue([request, { ...request, id: "help-2" }]);
    tx.notifications.create.mockRejectedValueOnce(new Error("mongo is down"));

    const result = await retryHelpRequestNotifications(now);

    expect(result.failed).toEqual(["help-1"]);
    expect(result.notified).toEqual(["help-2"]);
  });
});

// The cron lock fails open (`acquireCronLock` returns true when Redis times out,
// and no job sets noOverlap), so two sweeps reading the same unstamped request is
// normal. Without a claim both notify and both stamp: the seller reads the same
// notice twice, and the second stamp overwrites the record of the first.
describe("the claim a notification sweep takes", () => {
  it("loses to another sweep and does not notify a second time", async () => {
    db.help_requests.findMany.mockResolvedValue([request]);
    db.shops.findUnique.mockResolvedValue({ sellerId: "seller-1" });
    db.help_requests.updateMany.mockResolvedValue({ count: 0 });

    const result = await retryHelpRequestNotifications(now);

    expect(result.skipped).toEqual([request.id]);
    expect(result.notified).toEqual([]);
    expect(tx.notifications.create).not.toHaveBeenCalled();
    expect(tx.help_requests.update).not.toHaveBeenCalled();
  });

  it("claims with the same conditions as the read, and frees only its own lease", async () => {
    db.help_requests.findMany.mockResolvedValue([request]);
    db.shops.findUnique.mockResolvedValue({ sellerId: "seller-1" });
    tx.notifications.create.mockRejectedValue(new Error("mongo is down"));

    const result = await retryHelpRequestNotifications(now);

    expect(result.failed).toEqual([request.id]);
    const [claim, release] = db.help_requests.updateMany.mock.calls.map((c: any) => c[0]);
    const lease = claim.data.sellerNotifyLeaseUntil as Date;
    expect(lease).toBeInstanceOf(Date);
    expect(JSON.stringify(claim.where)).toContain("sellerNotifiedAt");
    // The release matches the lease this run set, so it cannot clear a lease
    // another sweep took in the gap.
    expect(release.where).toEqual({ id: request.id, sellerNotifyLeaseUntil: lease });
    expect(release.data).toEqual({ sellerNotifyLeaseUntil: null });
  });

  it("ends the claim in the transaction that stamps the request", async () => {
    db.help_requests.findMany.mockResolvedValue([request]);
    db.shops.findUnique.mockResolvedValue({ sellerId: "seller-1" });
    tx.help_requests.update.mockResolvedValue({ ...request, sellerNotifiedAt: now });

    await retryHelpRequestNotifications(now);

    const stamp = tx.help_requests.update.mock.calls[0][0];
    expect(stamp.data.sellerNotifiedAt).toBeInstanceOf(Date);
    expect(stamp.data.sellerNotifyLeaseUntil).toBeNull();
  });

  it("asks for the stamp and the lease as absent as well as null", () => {
    const where: any = claimableHelpRequestWhere("help-1", now);
    const json = JSON.stringify(where);
    expect(json).toContain('"isSet":false');
    const leaseArm = where.AND.find((clause: any) => JSON.stringify(clause).includes("sellerNotifyLeaseUntil"));
    expect(leaseArm.OR.some((arm: any) => arm.sellerNotifyLeaseUntil === null)).toBe(true);
    expect(leaseArm.OR.some((arm: any) => arm.sellerNotifyLeaseUntil?.isSet === false)).toBe(true);
  });
});

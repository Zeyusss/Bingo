// The refund reconcile sweep's own behaviour, driven through the function the job now registers
// rather than through the cron wrapper's closure.
//
// The row's point is not the sentence: it is that a per-order failure was invisible to every suite,
// because the job's body was built inside `scheduleJob(...)` and nothing could call it. So the two
// claims here are the ones a suite could not make before - the sweep keeps going after one order
// throws, and it says which order and why - plus the registration strings, because an extraction
// can leave a job registered under a name the dashboard and the job-runs table no longer read.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  scheduleJob: jest.fn((_name: string, _expression: string, handler: unknown) => handler),
}));

jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: () => ({ heartbeatMs: 60_000 }),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { orders: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() } },
}));

jest.mock("@packages/libs/cron-lock", () => ({
  __esModule: true,
  acquireCronLock: jest.fn(),
}));

jest.mock("@packages/mail", () => ({ __esModule: true, sendEmail: jest.fn() }));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

// The registered handler passes the real per-order step, so a case that drives the registration has
// to be able to make one order throw. The sweep's own cases inject their own `settleOne` and never
// reach this mock.
jest.mock("../../apps/order-service/src/utils/settle-pending-refund", () => ({
  __esModule: true,
  PENDING_REFUND_SELECT: {},
  settlePendingRefund: jest.fn(),
}));

import { runRefundReconciliation, reconcileRefundsJob } from "../../apps/order-service/src/jobs/order-lifecycle.job";
import { scheduleJob } from "@packages/libs/lifecycle";
import { recordJobRun } from "@packages/libs/job-runs";
import { acquireCronLock } from "@packages/libs/cron-lock";
import prisma from "@packages/libs/prisma";
import { jobRunStatusOf } from "../../apps/order-service/src/jobs/job-run-status";
import { settlePendingRefund } from "../../apps/order-service/src/utils/settle-pending-refund";

const schedule = scheduleJob as unknown as jest.Mock;
const record = recordJobRun as unknown as jest.Mock;
const lock = acquireCronLock as unknown as jest.Mock;
const db = prisma as any;
const settleStep = settlePendingRefund as unknown as jest.Mock;

// Captured at import, because `beforeEach` clears the mock: the registration happened when the job
// module loaded, and that call is the thing the dashboard and the job-runs table depend on.
const registrationAtLoad = schedule.mock.calls.slice();

const orders = () => [{ id: "first" }, { id: "second" }];

const deps = (settleOne: any) => ({
  db: { orders: { findMany: jest.fn(async () => orders()) } },
  settleOne,
  acquireLock: jest.fn(async () => true),
  alert: jest.fn(async (_message: string) => {}),
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
});

beforeEach(() => {
  jest.clearAllMocks();
  lock.mockResolvedValue(true);
  db.orders.findMany.mockResolvedValue([]);
});

describe("the refund reconcile sweep", () => {
  it("still attempts the next order when one throws, and names that order and why", async () => {
    // The claim the row exists for. Without the per-order catch the loop ends at the throw, so the
    // second order is never asked about and nothing anywhere says so.
    const settleOne = jest.fn(async (order: any) => {
      if (order.id === "first") {
        throw new Error(
          "the refund_committed event could not be appended, so the retry's write was rolled back: the log is down",
        );
      }
      return { state: "pending" };
    });
    const d = deps(settleOne);

    const outcome = await runRefundReconciliation(d as any);

    expect(settleOne.mock.calls.map((call: any[]) => call[0].id)).toEqual(["first", "second"]);
    // The returned object is read here rather than dropped: the second order answered `pending`, the
    // first threw, so the counts say so and the status rule turns the failure into Failed.
    expect(outcome).toEqual({
      failed: 1,
      details: expect.objectContaining({ checked: 2, settled: 0, pending: 1, failed: 1 }),
    });
    expect(jobRunStatusOf(outcome)).toBe("Failed");
    // The sentence, and the error's own message inside it: the step writes in more than one place,
    // so the sweep cannot name the write and the error is what does.
    const said = d.logger.error.mock.calls.map((call: any[]) => String(call[0])).join("\n");
    expect(said).toContain("settlePendingRefund threw for order first");
    expect(said).toContain("the log is down");
    expect(said).not.toContain("Failed to reconcile refund for order");
    // One alert for the run, carrying the count and which order last failed.
    expect(d.alert).toHaveBeenCalledTimes(1);
    const alert = String(d.alert.mock.calls[0][0]);
    expect(alert).toContain("1 cancelled order(s)");
    expect(alert).toContain("first: the refund_committed event could not be appended");
  });

  // One case per state `settlePendingRefund` can answer with, because a count and a subtraction are
  // indistinguishable while every order lands in the same bucket - which is exactly how the previous
  // head had a green case asserting that two pending refunds had settled. Each case drives a whole
  // run in one state and names the one bucket that may move.
  it.each([
    ["refunded", "settled"],
    ["pending", "pending"],
    ["manual", "manual"],
    ["skipped", "skipped"],
  ])("counts a %s answer in its own bucket and nowhere else", async (state, bucket) => {
    const d = deps(jest.fn(async () => ({ state })));

    const outcome = await runRefundReconciliation(d as any);

    const details: any = { checked: 2, settled: 0, pending: 0, manual: 0, skipped: 0, unknown: 0, failed: 0 };
    details[bucket] = 2;
    expect(outcome).toEqual({ failed: 0, details });
  });

  it("counts checked as the sum of the buckets, one order per state", async () => {
    // The identity, on a run that fills every bucket at once: checked === settled + pending +
    // manual + skipped + unknown + failed, every term a `+=` on the branch that ran. Counted from the page
    // length instead, this holds today only because the catch keeps going, and a `continue` or a
    // guard added later breaks it without any case noticing.
    const answers = ["refunded", "pending", "manual", "skipped"];
    const fourOrders = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
    const d = deps(jest.fn(async (order: any) => ({ state: answers[fourOrders.indexOf(order)] })));
    d.db.orders.findMany = jest.fn(async () => fourOrders);

    const outcome = await runRefundReconciliation(d as any);

    const details = (outcome as any).details;
    expect(details).toEqual({
      checked: 4,
      settled: 1,
      pending: 1,
      manual: 1,
      skipped: 1,
      unknown: 0,
      failed: 0,
    });
    expect(details.checked).toBe(
      details.settled + details.pending + details.manual + details.skipped + details.unknown + details.failed,
    );
  });

  it("counts a state the chain does not name in its own bucket, and the sum still holds", async () => {
    // `SettleState` is closed at four today, so this branch is unreachable in the type sense and
    // the cast below is the only way to reach it. That is the point: the day a fifth member is
    // added, the number must land in a bucket that is obviously wrong rather than vanish from the
    // sum - the shape the payment-provider guard had, catching the arm that says nothing and
    // missing the one that says something in an existing word.
    const answers: Record<string, any> = { first: "refunded", second: "a-state-nobody-named-yet" };
    const d = deps(jest.fn(async (order: any) => ({ state: answers[order.id] })));

    const outcome = await runRefundReconciliation(d as any);

    const details = (outcome as any).details;
    expect(details).toEqual({
      checked: 2,
      settled: 1,
      pending: 0,
      manual: 0,
      skipped: 0,
      unknown: 1,
      failed: 0,
    });
    expect(details.checked).toBe(
      details.settled + details.pending + details.manual + details.skipped + details.unknown + details.failed,
    );
  });

  it("records Failed for the run when one order threw, through the registered handler", async () => {
    // End to end rather than through the sweep alone: the registration is what writes the row the
    // dashboard reads, and the empty object used to make this Success.
    db.orders.findMany.mockResolvedValue(orders());
    settleStep.mockRejectedValueOnce(new Error("the log is down")).mockResolvedValue({ state: "pending" });

    await (reconcileRefundsJob as unknown as () => Promise<void>)();

    expect(record).toHaveBeenCalledWith(
      "order_reconcile_refunds",
      expect.objectContaining({
        status: "Failed",
        error: expect.stringContaining("1 of the items this run handled failed"),
        details: {
          checked: 2,
          settled: 0,
          pending: 1,
          manual: 0,
          skipped: 0,
          unknown: 0,
          failed: 1,
          lastFailure: "first: the log is down",
        },
      }),
    );
  });

  it("records Success with the counts when no order failed, and counts pending as pending", async () => {
    // Pending is the ordinary answer for a card refund, so this run is a success and has settled
    // nothing: the previous head asserted `settled: 2` here, which is the defect one field over.
    db.orders.findMany.mockResolvedValue(orders());
    settleStep.mockResolvedValue({ state: "pending" });

    await (reconcileRefundsJob as unknown as () => Promise<void>)();

    expect(record).toHaveBeenCalledWith(
      "order_reconcile_refunds",
      expect.objectContaining({
        status: "Success",
        details: { checked: 2, settled: 0, pending: 2, manual: 0, skipped: 0, unknown: 0, failed: 0 },
      }),
    );
  });

  it("alerts nobody when every order settles", async () => {
    const d = deps(jest.fn(async () => ({ state: "pending" })));

    await runRefundReconciliation(d as any);

    expect(d.alert).not.toHaveBeenCalled();
    expect(d.logger.error).not.toHaveBeenCalled();
  });

  it("does nothing at all when another instance holds the lock", async () => {
    // The lock belongs to the registration rather than the sweep, so this drives the registered
    // handler: a sweep that found the lock held did no work, and the run is not recorded either -
    // recording it as a success is how a job that stopped firing looks healthy.
    lock.mockResolvedValue(false);

    await (reconcileRefundsJob as unknown as () => Promise<void>)();

    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("asks for nothing when no order is pending", async () => {
    const settleOne = jest.fn();
    const d = deps(settleOne);
    d.db.orders.findMany = jest.fn(async () => []);

    await expect(runRefundReconciliation(d as any)).resolves.toEqual({});
    expect(settleOne).not.toHaveBeenCalled();
  });

  it("keeps the registration the dashboard and the job-runs table read", async () => {
    // Three strings, and the third is only observable by running the registered handler once: the
    // job id reaches `recordJobRun` through `trackedRun`, which is local to the module.
    const registration = registrationAtLoad.find((call: any[]) => call[0] === "order-reconcile-refunds");
    expect(registration).toBeDefined();
    expect(registration![1]).toBe("*/30 * * * *");
    expect(typeof registration![2]).toBe("function");

    await (reconcileRefundsJob as unknown as () => Promise<void>)();

    expect(record).toHaveBeenCalledWith("order_reconcile_refunds", expect.objectContaining({ status: expect.anything() }));
  });
});

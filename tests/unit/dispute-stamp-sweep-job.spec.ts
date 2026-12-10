// The job's own body, not only the pure function it calls.
//
// The failure this covers is the one a fake of the sweep can never show: the job hands
// the sweep `(stripe as any).disputes`, and a client without that member type-checks and
// then throws on the first payment. Read per payment, that is one warning and no stamp,
// every twenty minutes, with the run recorded as a success - so a sweep that stamps
// nothing looks exactly like a sweep with nothing to stamp. The body has to refuse it
// once and record a failed run.
//
// The sweep itself registers crons at import, so the body is exported with its
// dependencies and exercised here directly.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
    reconciliation_work_items: { findUnique: jest.fn(), create: jest.fn() },
    $transaction: jest.fn(),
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

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } },
}));

jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));

import { runDisputeStampSweepJob } from "../../apps/order-service/src/jobs/order-lifecycle.job";

const makeDeps = (overrides: Record<string, unknown> = {}) => {
  const findMany = jest.fn().mockResolvedValue([]);
  const updateMany = jest.fn().mockResolvedValue({ count: 0 });
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
  return {
    orders: { findMany, updateMany, count: jest.fn().mockResolvedValue(0) },
    disputes: { list: jest.fn().mockResolvedValue({ data: [] }) },
    logger,
    ...overrides,
    // kept reachable for the assertions
    findMany,
    updateMany,
    error: logger.error,
    warning: logger.warning,
  };
};

describe("the dispute stamp sweep job", () => {
  it("records a failed run when the provider client carries no dispute reader", async () => {
    const deps = makeDeps({ disputes: undefined });

    // Thrown, not returned as details: the run's status is what the dashboard reads, and a
    // `failed` field in the details is a number nothing looks at.
    await expect(runDisputeStampSweepJob(deps as any)).rejects.toThrow(/stripe\.disputes/);
    expect(deps.error).toHaveBeenCalledWith(expect.stringContaining("stripe.disputes"));
    // Refused before a row is read, so no run can record "looked at 25, stamped 0" as a
    // success while the reader is missing.
    expect(deps.findMany).not.toHaveBeenCalled();
    expect(deps.warning).not.toHaveBeenCalled();
  });

  it("records a failed run when every ask on the page was refused", async () => {
    const deps = makeDeps();
    deps.findMany
      .mockResolvedValueOnce([
        { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
        { id: "o2", paymentIntentId: "pi_2", refundStatus: "pending" },
      ])
      .mockResolvedValue([]);
    (deps.disputes as any).list = jest.fn().mockRejectedValue(new Error("provider down"));

    // A provider that has stopped answering reads on the dashboard exactly like a sweep with
    // nothing to stamp unless the run itself is recorded as a failure.
    await expect(runDisputeStampSweepJob(deps as any)).rejects.toThrow(
      /every one of the 2 payment\(s\) asked across both passes could not be read/
    );
    // Both rows were asked about and left, so both keep their place: the mark is the only
    // write, and it was made before the run was called a failure.
    expect(deps.warning).toHaveBeenCalledTimes(2);
    expect(deps.updateMany).toHaveBeenCalledTimes(1);
  });

  it("is still a success when the provider refused only some of the asks", async () => {
    const deps = makeDeps();
    // The stamp matches one order, so the run has something to show for itself.
    deps.updateMany.mockResolvedValue({ count: 1 });
    deps.findMany
      .mockResolvedValueOnce([
        { id: "o1", paymentIntentId: "pi_1", refundStatus: "manual" },
        { id: "o2", paymentIntentId: "pi_2", refundStatus: "pending" },
      ])
      .mockResolvedValue([]);
    (deps.disputes as any).list = jest.fn(async (params: any) => {
      if (params.payment_intent === "pi_1") throw new Error("provider down");
      return { data: [{ id: "dp_2", status: "lost" }] };
    });

    const outcome = await runDisputeStampSweepJob(deps as any);

    // One payment was answered for, so the run did work and is not a failure; the count says
    // one ask was refused.
    expect(outcome.details).toMatchObject({ looked: 2, stamped: 1, asked: 2, won: 0, failed: 1 });
    // The second pass ran as well and had nothing of its own to ask about.
    expect((outcome.details as any).secondPass).toMatchObject({ asked: 0, stamped: 0, depth: 0 });
  });
});

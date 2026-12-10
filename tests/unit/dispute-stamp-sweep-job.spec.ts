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
    orders: { findMany, updateMany },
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

    const outcome = await runDisputeStampSweepJob(deps as any);

    expect(outcome).toEqual({ details: { failed: true } });
    expect(deps.error).toHaveBeenCalledWith(expect.stringContaining("stripe.disputes"));
    // Refused before a row is read, so no run can record "looked at 25, stamped 0" as a
    // success while the reader is missing.
    expect(deps.findMany).not.toHaveBeenCalled();
    expect(deps.warning).not.toHaveBeenCalled();
  });
});

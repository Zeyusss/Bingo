// The job's own body, run the way the cron runs it.
//
// The replay comparison leaves rows that are not the product's out and carries how many, and
// the one caller where that count matters is this job: its record is what the dashboard shows
// at 03:00, and a summary that says how many orders were compared without saying how many were
// left out reads as a whole table when it is a filtered one.
//
// The shape that made this worth a case: the job used to destructure four fields out of the
// replay and rebuild a literal for `summariseReplayFindings`. When the type gained a required
// `excludedFixtures`, that reconstruction was a type error - and, in behaviour, a dropped count.
// These cases run the real summariser over a replay that carries a non-zero count, so the
// assertion is about the sentence an operator reads rather than about the call shape.
//
// `scheduleJob` is stubbed to hand back the handler it is given, which is how the other job
// specs in this directory drive a body without starting a scheduler.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  scheduleJob: (_name: string, _expression: string, handler: unknown) => handler,
}));

jest.mock("@packages/libs/cron-lock", () => ({
  __esModule: true,
  acquireCronLock: jest.fn().mockResolvedValue(true),
}));

const mockRecordJobRun = jest.fn().mockResolvedValue(undefined);
jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  recordJobRun: (...args: unknown[]) => mockRecordJobRun(...args),
}));

const mockLoggerError = jest.fn();
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  // `warning`, not `warn`: the real class has no `warn`, and a mock that offers one is a suite
  // that cannot fail - logger-mock-surface.spec.ts is what says so, and it caught this one in CI
  // rather than here.
  createLogger: () => ({ error: (...args: unknown[]) => mockLoggerError(...args), info: jest.fn(), warning: jest.fn() }),
}));

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

const mockFindProjectionDrift = jest.fn();
jest.mock("../../apps/order-service/src/utils/order-events-replay", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/order-events-replay");
  return { ...actual, findProjectionDrift: (...args: unknown[]) => mockFindProjectionDrift(...args) };
});

const run = require("../../apps/order-service/src/jobs/order-events-replay.schedule");

const drift = {
  orderId: "o1",
  kind: "status",
  column: "status",
  derived: "Cancelled",
  detail: "the log says Cancelled and the column says Delivered",
  lastEvent: null,
};

beforeEach(() => {
  mockRecordJobRun.mockClear();
  mockLoggerError.mockClear();
  mockFindProjectionDrift.mockReset();
});

describe("the nightly replay's record carries the whole replay", () => {
  it("says how many orders it left out of the comparison, on a night that found drift", async () => {
    mockFindProjectionDrift.mockResolvedValue({ orders: 4, compared: 3, findings: [drift], heals: 0, excludedFixtures: 3 });
    await run.orderEventsReplayJob();
    expect(mockRecordJobRun).toHaveBeenCalledTimes(1);
    const [, record] = mockRecordJobRun.mock.calls[0];
    expect(record.status).toBe("Failed");
    // The count reached the sentence through the real summariser, not through a literal this
    // file rebuilt: that is the defect the reconstruction had, and this is the assertion that
    // would have caught it.
    expect(record.error).toContain("3 order(s) left out because their sessionId is not one this checkout minted");
    expect(mockLoggerError.mock.calls[0][0]).toContain("3 order(s) left out because their sessionId is not one this checkout minted");
  });

  it("still records a quiet night as a success, and says nothing about fixtures", async () => {
    mockFindProjectionDrift.mockResolvedValue({ orders: 5, compared: 5, findings: [], heals: 1, excludedFixtures: 0 });
    await run.orderEventsReplayJob();
    const [, record] = mockRecordJobRun.mock.calls[0];
    expect(record.status).toBe("Success");
    expect(record.details).toEqual({ orders: 5, compared: 5, withoutEvents: 0, heals: 1, excludedFixtures: 0 });
    expect(mockLoggerError).not.toHaveBeenCalled();
  });

  it("does not acquire the lock twice over, and does nothing when the lock is held", async () => {
    const { acquireCronLock } = require("@packages/libs/cron-lock");
    acquireCronLock.mockResolvedValueOnce(false);
    await run.orderEventsReplayJob();
    expect(mockFindProjectionDrift).not.toHaveBeenCalled();
    expect(mockRecordJobRun).not.toHaveBeenCalled();
  });
});

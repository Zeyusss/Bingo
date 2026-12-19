// The queue's read, and the two failures it can have.
//
// `recordReconciliation` reads the record before it writes one, because the record's clock is what
// ages a payment into escalation. The read used to sit in an empty catch, so a Redis fault and a
// corrupt entry were the same thing: "no record", and the write then replaced a record it could not
// see - resetting `createdAt` (which keeps the payment from ever reaching an hour old) and
// `lastEscalatedAt` (which lets it escalate twice in a day).
//
// These cases drive the two failures apart: a corrupt entry is still replaced, a fault is not.
// The queue module builds a Prisma client and a Redis client at import time, and neither has an
// address in a unit run: only the read and the write are under test here, and both are driven
// through the double the cases hand in.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { hget: jest.fn(), hset: jest.fn() } }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));
jest.mock("@packages/libs/notify/admins", () => ({ adminRecipient: jest.fn() }));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({ stripe: null }));

import { recordReconciliation } from "../../apps/order-service/src/utils/reconciliation-queue";

const cacheWith = (over: Record<string, any> = {}) => ({
  hget: jest.fn(async () => null),
  hset: jest.fn(async () => 1),
  ...over,
});

it("refuses to write when the read faults, instead of replacing a record it cannot see", async () => {
  const cache = cacheWith({
    hget: jest.fn(async () => {
      throw new Error("Connection is closed.");
    }),
  });

  await expect(
    recordReconciliation({ eventId: "evt_1", kind: "charge.refunded", redis: cache }),
  ).rejects.toThrow(/could not be read .*Connection is closed.*refusing to lose its clock/s);

  // The refusal is the point: nothing was written, so the record that was there keeps its clock.
  expect(cache.hset).not.toHaveBeenCalled();
});

it("still replaces a record that will not parse, because a corrupt entry has no clock to lose", async () => {
  const cache = cacheWith({ hget: jest.fn(async () => "{not json") });

  const record = await recordReconciliation({
    eventId: "evt_1",
    kind: "charge.refunded",
    redis: cache,
    now: new Date("2026-12-19T00:00:00.000Z"),
  });

  expect(record.createdAt).toBe("2026-12-19T00:00:00.000Z");
  expect(cache.hset).toHaveBeenCalledTimes(1);
});

it("keeps the clock of a record it can read", async () => {
  const existing = {
    eventId: "evt_1",
    intentId: "pi_1",
    sessionId: null,
    kind: "charge.refunded",
    orderIds: ["order-1"],
    createdAt: "2026-12-01T00:00:00.000Z",
    lastEscalatedAt: "2026-12-02T00:00:00.000Z",
  };
  const cache = cacheWith({ hget: jest.fn(async () => JSON.stringify(existing)) });

  const record = await recordReconciliation({
    eventId: "evt_1",
    kind: "charge.refunded",
    redis: cache,
    now: new Date("2026-12-19T00:00:00.000Z"),
  });

  // The redelivery must not reset the clock: that is what the read is for.
  expect(record.createdAt).toBe("2026-12-01T00:00:00.000Z");
  expect(record.lastEscalatedAt).toBe("2026-12-02T00:00:00.000Z");
});

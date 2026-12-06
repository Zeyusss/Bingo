// Rows 401 and 404: the log consumer that gave up and said so once, and the
// offset that never moved past a line it could not read.
//
// 401 - five retries over about 26 seconds, then start() logged "live logs are
// off until the service restarts" and returned. A broker blip during a deploy
// ended the admin log stream for the life of the process.
//
// 404 - resolveOffset was called after the parse, so a message that threw in
// JSON.parse never resolved its offset, and neither did a tombstone. With
// autoCommit on, the committed position stays behind such a message, so it is
// redelivered after every restart and everything behind it waits.

const mockConnect = jest.fn();
const mockSubscribe = jest.fn();
const mockRun = jest.fn();
const mockDisconnect = jest.fn();
const mockClients = new Set<any>();

jest.mock("@packages/libs/kafka", () => ({
  __esModule: true,
  kafkaEnabled: true,
  kafka: {
    consumer: () => ({
      connect: mockConnect,
      subscribe: mockSubscribe,
      run: mockRun,
      disconnect: mockDisconnect,
    }),
  },
}));

// logger-consumer imports the live socket set from main, and main validates env
// and listens on a port at import time. Only the set is wanted here.
jest.mock("../../apps/logger-service/src/main", () => ({
  __esModule: true,
  clients: mockClients,
}));

import { LogConsumerService } from "../../apps/logger-service/src/logger-consumer";

const logLine = {
  type: "info",
  message: "a log line",
  timestamp: "2026-12-06T15:00:00.000Z",
  source: "test",
};

beforeEach(() => {
  jest.clearAllMocks();
  mockClients.clear();
  mockSubscribe.mockResolvedValue(undefined);
  mockRun.mockResolvedValue(undefined);
  mockConnect.mockResolvedValue(undefined);
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

// A started consumer holds a 3-second interval, which would keep the test
// process alive long after the assertions are done.
const started: LogConsumerService[] = [];

afterEach(async () => {
  for (const consumer of started) {
    await consumer.stop();
  }
  started.length = 0;
  jest.restoreAllMocks();
});

const build = (sleep?: (ms: number) => Promise<void>) => {
  const consumer = new LogConsumerService({
    enabled: true,
    consumer: {
      connect: mockConnect,
      subscribe: mockSubscribe,
      run: mockRun,
      disconnect: mockDisconnect,
    },
    sleep,
  });
  started.push(consumer);
  return consumer;
};

it("keeps trying past the sixth failure instead of giving up for the life of the process", async () => {
  // The old ceiling was five retries, so a sixth attempt never happened.
  for (let i = 0; i < 6; i += 1) {
    mockConnect.mockRejectedValueOnce(new Error("kafka is down"));
  }
  const sleeps: number[] = [];
  const consumer = build(async (ms) => {
    sleeps.push(ms);
  });

  await consumer.start();

  expect(mockConnect).toHaveBeenCalledTimes(7);
  expect(consumer.getStatus().connected).toBe(true);
  expect(consumer.getStatus().batchLoopRunning).toBe(true);
  expect(sleeps).toEqual([2000, 3000, 4500, 6750, 10125, 15188]);
});

it("stops growing the wait at a minute but never stops trying", async () => {
  const sleeps: number[] = [];
  const consumer = build(async (ms) => {
    sleeps.push(ms);
    // Break out of the endless loop so the test can look at the ladder.
    if (sleeps.length === 30) throw new Error("enough");
  });
  mockConnect.mockRejectedValue(new Error("kafka is down"));

  await expect(consumer.start()).rejects.toThrow("enough");

  expect(mockConnect).toHaveBeenCalledTimes(30);
  expect(sleeps.every((ms) => ms <= 60000)).toBe(true);
  expect(sleeps[sleeps.length - 1]).toBe(60000);
  expect(consumer.getStatus().connected).toBe(false);
  expect(consumer.getStatus().lastConnectError).toBe("kafka is down");
});

it("a second start does not start a second consumer", async () => {
  // main.ts and the module itself both used to call this, and the loser of the
  // race reported Kafka as unreachable on a healthy boot.
  const consumer = build(async () => {});

  await consumer.start();
  await consumer.start();

  expect(mockConnect).toHaveBeenCalledTimes(1);
  expect(mockRun).toHaveBeenCalledTimes(1);
});

it("moves the offset past a line it cannot read, and past a tombstone", async () => {
  const consumer = build(async () => {});
  await consumer.start();

  const eachBatch = mockRun.mock.calls[0][0].eachBatch;
  const resolved: string[] = [];
  await eachBatch({
    batch: {
      messages: [
        { value: Buffer.from("this is not json"), offset: "5" },
        { value: Buffer.from(JSON.stringify(logLine)), offset: "6" },
        { value: null, offset: "7" },
      ],
    },
    resolveOffset: (offset: string) => resolved.push(offset),
    heartbeat: async () => {},
  });

  // Both unreadable messages resolve as well: holding the position for a line
  // that will never parse blocks every line behind it after a restart.
  expect(resolved).toEqual(["5", "6", "7"]);
  // The readable one was queued; the other two were skipped, not queued.
  expect(consumer.getStatus().queueSize).toBe(1);
});

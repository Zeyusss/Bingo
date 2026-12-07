// Row 176: a users-events message with no value was dropped without being
// queued, so its offset was never the newest one committed and Kafka never
// redelivered it - the record was skipped for good. The batch commits the
// newest offset in the partition, so the assertion that matters is the offset
// passed to commitOffsets, not that nothing threw.
const mockConsumer = {
  connect: jest.fn(async () => {}),
  subscribe: jest.fn(async () => {}),
  run: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  commitOffsets: jest.fn(async () => {}),
};

jest.mock("@packages/libs/kafka", () => ({
  __esModule: true,
  kafkaEnabled: false,
  kafka: { consumer: () => mockConsumer },
}));

// main.ts imports the lifecycle module, which imports the log producer; neither
// is under test here, and the producer needs Kafka credentials at construction.
// main.ts builds a logger at import time, and the logger module constructs a Kafka
// producer the moment it is loaded. Neither is under test here.
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  installGracefulShutdown: jest.fn(),
  scheduleJob: jest.fn(),
}));

jest.mock("../../apps/kafka-service/src/services/analytics.service", () => ({
  __esModule: true,
  updateUserAnalytics: jest.fn(async () => {}),
  updateShopAnalytics: jest.fn(async () => {}),
  // Row 860: main.ts asks which events are shop traffic, so the predicate has to be
  // the real one here - a stub would let a TypeError decide what the batch records.
  countsAsShopTraffic: jest.requireActual(
    "../../apps/kafka-service/src/services/analytics.service",
  ).countsAsShopTraffic,
}));

const TOPIC = "users-events";

let queueKafkaMessage: (args: {
  topic: string;
  partition: number;
  message: { value: Buffer | null; offset: string };
}) => Promise<void>;
let processQueue: () => Promise<void>;

beforeAll(() => {
  // main.ts validates its env at import time and starts the 3s tick; the tick is
  // fake so the test drives processQueue itself.
  process.env.DATABASE_URL = "mongodb://example.invalid/test";
  process.env.INTERNAL_SERVICE_TOKEN = "test-token";
  jest.useFakeTimers();
  const main = require("../../apps/kafka-service/src/main");
  queueKafkaMessage = main.queueKafkaMessage;
  processQueue = main.processQueue;
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  mockConsumer.commitOffsets.mockClear();
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const message = (offset: string, value: Buffer | null) => ({
  topic: TOPIC,
  partition: 0,
  message: { value, offset },
});

it("commits past a message with no value instead of leaving its offset behind", async () => {
  // The null is the newest record in the batch. Without the fix the queue holds
  // only offset 6 and the commit is 7, which puts the null at 7 permanently in
  // the past: Kafka will never deliver it again.
  await queueKafkaMessage(message("6", Buffer.from(JSON.stringify({ action: "not-an-action" }))));
  await queueKafkaMessage(message("7", null));

  await processQueue();

  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("has no value"));
});

it("commits past a payload that parses to null instead of losing the batch", async () => {
  // JSON.parse("null") is null, not an error, so the parse-failure fallback
  // never ran and event.action threw inside the batch: after the queue was
  // emptied and before the commit, so the batch was lost and the same records
  // came back on every pass.
  await queueKafkaMessage(message("12", Buffer.from("null")));

  await expect(processQueue()).resolves.toBeUndefined();
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "13" },
  ]);
});

it("still commits past a message that is not valid JSON", async () => {
  await queueKafkaMessage(message("9", Buffer.from("{not json")));
  await processQueue();

  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "10" },
  ]);
});

it("waits for a batch that is being written instead of returning at once", async () => {
  // The shutdown calls processQueue() in onDrained. It used to return
  // immediately while a batch was mid-write, which is the one case it exists
  // for: disconnect then raced the commit and process.exit cut it.
  const { updateUserAnalytics } = require("../../apps/kafka-service/src/services/analytics.service");
  let release: () => void = () => {};
  updateUserAnalytics.mockImplementation(
    () => new Promise<void>((resolve) => { release = resolve; }),
  );

  await queueKafkaMessage(
    message("20", Buffer.from(JSON.stringify({ action: "product_view", userId: "u1" }))),
  );

  const first = processQueue();
  let secondResolved = false;
  const second = processQueue().then(() => {
    secondResolved = true;
  });

  await Promise.resolve();
  expect(secondResolved).toBe(false);

  release();
  await first;
  await second;

  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "21" },
  ]);
});

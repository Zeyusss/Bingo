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
jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  installGracefulShutdown: jest.fn(),
  scheduleJob: jest.fn(),
}));

jest.mock("../../apps/kafka-service/src/services/analytics.service", () => ({
  __esModule: true,
  updateUserAnalytics: jest.fn(async () => {}),
  updateShopAnalytics: jest.fn(async () => {}),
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

it("still commits past a message that is not valid JSON", async () => {
  await queueKafkaMessage(message("9", Buffer.from("{not json")));
  await processQueue();

  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "10" },
  ]);
});

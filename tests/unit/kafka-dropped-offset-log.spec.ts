// The batch commits the newest offset per partition whether or not every event in it
// was written, so an event whose write failed is committed past and Kafka never
// delivers it again. That is the loss row 575 is about, and the log line is what
// makes it recoverable: without the offset in it the record is gone and nobody can
// say from where. So the assertion is that the line exists and carries the topic,
// the partition and the offset that was committed past.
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

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  installGracefulShutdown: jest.fn(),
  scheduleJob: jest.fn(),
}));

// The write fails the way an exhausted merge fails: the module's own contract says it
// reports rather than swallowing, and the consumer's catch is what turns that report
// into a commit.
const mockUpdateUserAnalytics = jest.fn(async () => {
  throw new Error(
    "userAnalytics for user u1 was not written: 10 attempts each found the row changed by another write.",
  );
});

jest.mock("../../apps/kafka-service/src/services/analytics.service", () => ({
  __esModule: true,
  updateUserAnalytics: (...args: any[]) => mockUpdateUserAnalytics(...args),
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
  mockUpdateUserAnalytics.mockClear();
});

const queue = (offset: string, body: Record<string, unknown>) =>
  queueKafkaMessage({
    topic: TOPIC,
    partition: 0,
    message: { value: Buffer.from(JSON.stringify(body)), offset },
  });

it("names the offset it commits past when an event's write failed", async () => {
  const lines: string[] = [];
  const spy = jest.spyOn(console, "error").mockImplementation((...args: any[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  });

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await processQueue();

  const dropped = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropped).toHaveLength(1);
  // The three things a person needs to find the record again.
  expect(dropped[0]).toContain(`${TOPIC}:0@7`);
  expect(dropped[0]).toContain("will not be redelivered");
  // The payload's own coordinates, so the record can be found in the origin topic.
  expect(dropped[0]).toContain("action=add_to_cart");
  expect(dropped[0]).toContain("productId=p1");
  // And why, in the same line, so it needs no joining against another log line.
  expect(dropped[0]).toContain("reason=userAnalytics for user u1 was not written");
  // And the commit that made it true.
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);

  spy.mockRestore();
});

it("says nothing when the write landed", async () => {
  mockUpdateUserAnalytics.mockImplementationOnce(async () => {});

  const lines: string[] = [];
  const spy = jest.spyOn(console, "error").mockImplementation((...args: any[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  });

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await processQueue();

  expect(lines.filter((line) => line.includes("[kafka-service] dropped"))).toHaveLength(0);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);

  spy.mockRestore();
});

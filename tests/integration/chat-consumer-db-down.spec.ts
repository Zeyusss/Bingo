const { assertTestDatabase } = require("../support/test-database");
// What a batch does when the database is unreachable.
//
// Only kafka and the redis badge counter are faked. The Prisma client is the
// real one, pointed at a port nothing listens on, so the failure is the failure
// a failover, a rolling deploy or a pool timeout produces - not a double's idea
// of one.
//
// The reviewer measured this at 8ec1a1c3 on a real mongod, database unreachable
// for a batch of three: eachBatch resolved the offset three times, stored
// nothing, and logged three drops. The batch was emptied instead of retried.
// This is the measurement that has to disagree.

let mockCaptured: ((payload: any) => Promise<void>) | null = null;

jest.mock("@packages/libs/kafka", () => ({
  kafkaEnabled: true,
  kafka: {
    consumer: () => ({
      events: { CRASH: "consumer.crash" },
      on: jest.fn(),
      connect: jest.fn(async () => undefined),
      subscribe: jest.fn(async () => undefined),
      run: jest.fn(async ({ eachBatch }: any) => {
        mockCaptured = eachBatch;
      }),
    }),
  },
}));

jest.mock("@packages/libs/redis/message.redis", () => ({
  __esModule: true,
  incrementUnseenCount: jest.fn(async () => undefined),
  unseenMessageKey: jest.fn(() => "unseen"),
}));

const message = (content: string, createdAt: string) => ({
  conversationId: "c1",
  senderId: "u1",
  senderType: "user",
  content,
  createdAt,
});

const batchFor = (messages: any[], startOffset = 7) => ({
  batch: {
    messages: messages.map((msg, index) => ({
      value: Buffer.from(JSON.stringify(msg)),
      offset: String(startOffset + index),
    })),
  },
  resolveOffset: jest.fn(),
  heartbeat: jest.fn(async () => undefined),
  commitOffsetsIfNecessary: jest.fn(async () => undefined),
});

beforeAll(async () => {
  // Nothing listens on this port, and the short selection timeout keeps the case
  // to a couple of seconds instead of Prisma's default.
  process.env.DATABASE_URL =
    "mongodb://127.0.0.1:27099/bingo_test_db_down?directConnection=true&serverSelectionTimeoutMS=250";
  // A file that names a database itself, rather than taking MONGO_TEST_URL, has to assert the
  // name too: nothing listens on 27099, and the name carries the test marker anyway.
  assertTestDatabase(process.env.DATABASE_URL, "tests/integration/chat-consumer-db-down.spec.ts");
  const { startConsumer } = require("../../apps/chatting-service/src/chat-message.consumer");
  await startConsumer();
});

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("leaves the batch unresolved and drops nothing when the database is unreachable", async () => {
  const payload = batchFor([
    message("one", "2026-12-07T09:00:00.123Z"),
    message("two", "2026-12-07T09:00:00.456Z"),
    message("three", "2026-12-07T09:00:00.789Z"),
  ]);

  await expect(mockCaptured!(payload)).rejects.toThrow();

  // Unresolved is what makes Kafka redeliver it. Resolving the offset is what
  // makes a drop permanent, so zero calls here is the whole point.
  expect(payload.resolveOffset).not.toHaveBeenCalled();
  expect(
    (console.error as jest.Mock).mock.calls.filter((call) =>
      String(call[0]).includes("skipping it so the batch can continue"),
    ),
  ).toHaveLength(0);
});

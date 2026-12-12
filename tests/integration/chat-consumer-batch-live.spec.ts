// The other half of the same decision, on a real mongod.
//
// A message the store refuses as malformed is dropped with a line and the batch
// moves on; a legacy-key collision is still answered as a skip; the messages
// behind both still land. This is what the wrap was for, and the connection case
// in chat-consumer-db-down.spec.ts must not take it away.
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

const scratchDatabaseUrl = (base: string): string => {
  const parsed = new URL(base);
  const name = parsed.pathname.replace(/^\//, "") || "bingo_test";
  parsed.pathname = `/${name}_consumer`;
  return parsed.toString();
};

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

// The schema stores these as ObjectIds, so the ids are 24 hex characters.
const conversationId = "64b7f0f0f0f0f0f0f0f0d010";
const senderId = "64b7f0f0f0f0f0f0f0f0d011";

const message = (content: string, createdAt: string) => ({
  conversationId,
  senderId,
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

let prisma: PrismaClient;

beforeAll(async () => {
  assertTestDatabase(scratchDatabaseUrl(url), "tests/integration/chat-consumer-batch-live.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = scratchDatabaseUrl(url);
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  // The unique index is the schema's, not the scratch database's: a database
  // created on the fly has no indexes, and without this one the collision path
  // below never fires and two rows land under the same key. The collection is
  // dropped first so a previous run's rows cannot block the index build.
  try {
    await prisma.$runCommandRaw({ drop: "message" });
  } catch {
    /* the collection may not exist yet, which is the normal first run */
  }
  const indexes = (await prisma.$runCommandRaw({
    createIndexes: "message",
    indexes: [
      {
        key: { conversationId: 1, clientMessageId: 1 },
        name: "conversationId_clientMessageId_key",
        unique: true,
      },
    ],
  })) as any;
  if (indexes?.ok !== 1) {
    throw new Error(`could not create the unique index: ${JSON.stringify(indexes)}`);
  }
  const { startConsumer } = require("../../apps/chatting-service/src/chat-message.consumer");
  await startConsumer();
});

beforeEach(async () => {
  await prisma.$runCommandRaw({ delete: "message", deletes: [{ q: {}, limit: 0 }] });
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterAll(async () => {
  await prisma?.$disconnect();
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("drops the message the store refuses and still stores the ones behind it", async () => {
  // The row the previous build wrote under the legacy key, so the first message
  // takes the collision path and is answered as a skip.
  await prisma.message.create({
    data: {
      id: "64b7f0f0f0f0f0f0f0f0d001",
      conversationId,
      senderId,
      senderType: "user",
      content: "are you there?",
      clientMessageId: `legacy:${senderId}:2026-12-07T09:00:00.123Z`,
      createdAt: new Date("2026-12-07T09:00:00.123Z"),
    },
  });

  const payload = batchFor([
    message("are you there?", "2026-12-07T09:00:00.123Z"), // collision: skipped
    message("not a date", "nonsense"), // malformed: dropped with a line
    message("I can pay today", "2026-12-07T09:00:00.456Z"), // stored
  ]);

  await expect(mockCaptured!(payload)).resolves.toBeUndefined();

  expect(payload.resolveOffset.mock.calls.map((call: any[]) => call[0])).toEqual(["7", "8", "9"]);
  const stored = await prisma.message.findMany({
    where: { conversationId },
    select: { content: true },
  });
  expect(stored.map((row) => row.content).sort()).toEqual(["I can pay today", "are you there?"]);
  expect(
    (console.error as jest.Mock).mock.calls.filter((call) =>
      String(call[0]).includes("skipping it so the batch can continue"),
    ),
  ).toHaveLength(1);
});

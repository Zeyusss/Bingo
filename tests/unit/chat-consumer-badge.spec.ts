// The badge member is written twice on the live path: once by the socket that
// stores the message, and once by this consumer when it reads the same message
// from Kafka. The consumer's insert hits the unique index and is skipped, and it
// used to count the badge anyway - which resurrected a member the reader had
// already cleared. Opening a thread then showed a badge for a message that was
// on screen, with no way to clear it but a reload.
//
// The rule pinned here: the consumer counts a badge only for a row it stored
// itself. A duplicate is skipped without touching the unseen set.

const created: string[] = [];
const incrementUnseenCount = jest.fn(async () => undefined);

jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: (...args: any[]) => incrementUnseenCount(...(args as [])),
  unseenMessageKey: (senderType: string, senderId: string, createdAt: string) =>
    `${senderType}:${senderId}:${createdAt}`,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: {
      create: jest.fn(async (args: any) => {
        const duplicate = (global as any).__duplicateNext;
        if (duplicate) {
          const error: any = new Error("E11000 duplicate key");
          error.code = "P2002";
          throw error;
        }
        created.push(args.data.content);
        return { id: "m1", ...args.data };
      }),
    },
  },
}));

let runBatch: ((payload: any) => Promise<void>) | null = null;

jest.mock("@packages/libs/kafka", () => ({
  kafkaEnabled: true,
  kafka: {
    consumer: () => ({
      events: { CRASH: "consumer.crash" },
      on: jest.fn(),
      connect: jest.fn(async () => undefined),
      subscribe: jest.fn(async () => undefined),
      run: jest.fn(async ({ eachBatch }: any) => {
        runBatch = eachBatch;
      }),
    }),
  },
}));

import { startConsumer } from "../../apps/chatting-service/src/chat-message.consumer";



const message = {
  conversationId: "c1",
  senderId: "s1",
  senderType: "seller",
  content: "still interested?",
  createdAt: "2026-12-06T09:00:00.000Z",
};

const batchFor = (msg: any, offset = "7") => ({
  batch: { messages: [{ value: Buffer.from(JSON.stringify(msg)), offset }] },
  resolveOffset: jest.fn(),
  heartbeat: jest.fn(async () => undefined),
  commitOffsetsIfNecessary: jest.fn(async () => undefined),
});

// This spec runs the consumer against a Kafka that is switched on, so it has to
// look like a deployment that configured one: without a key the service refuses
// to start at all (row 400), which is the right answer to a different question.
const savedKafkaKey = process.env.KAFKA_API_KEY;

beforeAll(async () => {
  process.env.KAFKA_API_KEY = "test-key";
  await startConsumer();
});

// A worker reuses its process across files: leaving the key set would hide the
// boot refusal from a later spec that expects it.
afterAll(() => {
  if (savedKafkaKey === undefined) delete process.env.KAFKA_API_KEY;
  else process.env.KAFKA_API_KEY = savedKafkaKey;
});

beforeEach(() => {
  incrementUnseenCount.mockClear();
  (global as any).__duplicateNext = false;
});

it("counts the badge for a message it stored itself", async () => {
  const payload = batchFor(message);

  await runBatch!(payload);

  expect(created).toContain("still interested?");
  expect(incrementUnseenCount).toHaveBeenCalledTimes(1);
  expect(incrementUnseenCount).toHaveBeenCalledWith(
    "user",
    "c1",
    "seller:s1:2026-12-06T09:00:00.000Z",
  );
  expect(payload.resolveOffset).toHaveBeenCalledWith("7");
});

it("leaves the unseen set alone for a row the socket already stored", async () => {
  // The socket stored this one and counted it, and the reader may already have
  // cleared it. Counting it again is the resurrection.
  (global as any).__duplicateNext = true;
  const payload = batchFor(message);

  await runBatch!(payload);

  expect(incrementUnseenCount).not.toHaveBeenCalled();
  // The offset still resolves: the message is stored, this consumer just did
  // not write it.
  expect(payload.resolveOffset).toHaveBeenCalledWith("7");
});

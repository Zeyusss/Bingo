// #1020, the half that turned a wrong read into an outage.
//
// The batch loop called `await storeMessage(msg)` with no try around it. The
// legacy-key path reads the stored row through the door, so when the door threw,
// the throw left `eachBatch` before the offset was resolved: the batch was
// redelivered onto the same read, the partition stalled, and everything behind
// it waited.
//
// The door here rejects the way it rejected in production. That is the point of
// this file: the fix is not that the door stopped throwing (that is
// tests/unit/message-unique-read-shape.spec.ts), it is that one unstorable
// message no longer takes the batch with it.

const rows: any[] = [];
const incrementUnseenCount = jest.fn(async () => undefined);
const readMessage = jest.fn();
// Which message the store refuses, and with what. Set per case.
let mockFailContent: string | null = null;
let mockFailError: any = null;

jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: (...args: any[]) => incrementUnseenCount(...(args as [])),
  unseenMessageKey: (senderType: string, senderId: string, createdAt: string) =>
    `${senderType}:${senderId}:${createdAt}`,
}));

jest.mock("@packages/libs/message-read", () => ({
  readMessage: (...args: any[]) => readMessage(...args),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The dead-letter copy: the drop path writes one before it counts the drop, so a spec that
    // drives a drop has to answer for it. This is the store, not the assertion - the copy's own
    // cases are in chat-dead-letter.spec.ts.
    chat_dead_letter: {
      create: jest.fn(async ({ data }: any) => ({ id: `dl${data.offset}`, ...data })),
    },
    message: {
      create: jest.fn(async ({ data }: any) => {
        if (mockFailContent !== null && data.content === mockFailContent) throw mockFailError;
        const duplicate = rows.some(
          (row) =>
            row.conversationId === data.conversationId &&
            row.clientMessageId === data.clientMessageId,
        );
        if (duplicate) {
          const error: any = new Error("E11000 duplicate key");
          error.code = "P2002";
          throw error;
        }
        const row = { id: `m${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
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

const message = (content: string, createdAt = "2026-12-07T09:00:00.123Z") => ({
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
  await startConsumer();
});

beforeEach(() => {
  rows.length = 0;
  mockFailContent = null;
  mockFailError = null;
  readMessage.mockReset();
  incrementUnseenCount.mockClear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("resolves the batch and stores the rest when the door throws on one message", async () => {
  // The row the previous build wrote under the legacy key, so the first message
  // below takes the legacy-key path and asks the door for that row.
  rows.push({
    id: "old-1",
    conversationId: "c1",
    senderId: "u1",
    senderType: "user",
    content: "are you there?",
    clientMessageId: "legacy:u1:2026-12-07T09:00:00.123Z",
    createdAt: new Date("2026-12-07T09:00:00.123Z"),
  });

  const validationError: any = new Error(
    "Unknown argument `conversationId_clientMessageId` in prisma.message.findMany()",
  );
  validationError.name = "PrismaClientValidationError";
  readMessage.mockRejectedValue(validationError);

  const payload = batchFor([
    message("are you there?"),
    message("I can pay today", "2026-12-07T09:00:00.456Z"),
  ]);

  await expect(runBatch!(payload)).resolves.toBeUndefined();

  // Both offsets resolved: the batch committed instead of being redelivered onto
  // the same throw.
  expect(payload.resolveOffset.mock.calls.map((call: any[]) => call[0])).toEqual(["7", "8"]);
  // The healthy message in the same batch was still stored.
  expect(rows.map((row) => row.content)).toEqual(["are you there?", "I can pay today"]);
  // The dropped message said so.
  expect(
    (console.error as jest.Mock).mock.calls.some((call) =>
      String(call[0]).includes("skipping it so the batch can continue"),
    ),
  ).toBe(true);
});

it("still resolves the offset of a message the store skipped as a replay", async () => {
  // The unwrapped path, unchanged: a replay is skipped, not dropped, and its
  // offset is resolved by the store's own answer.
  const withId = { ...message("I can pay today"), clientMessageId: "client-abc" };
  await runBatch!(batchFor([withId], 7));

  const payload = batchFor([withId], 7);
  await runBatch!(payload);

  expect(rows).toHaveLength(1);
  expect(payload.resolveOffset.mock.calls.map((call: any[]) => call[0])).toEqual(["7"]);
});

// The wrap decided one thing for every failure: drop it and move on. That is
// right for a message the store will never accept and wrong for a database it
// cannot reach, where the drop deletes every message in the batch. The reviewer
// measured three of three gone on a failover. These pin the split.
const dropLines = () =>
  (console.error as jest.Mock).mock.calls.filter((call) =>
    String(call[0]).includes("skipping it so the batch can continue"),
  ).length;

it("rethrows a connection failure so the batch is retried instead of emptied", async () => {
  mockFailContent = "one";
  mockFailError = Object.assign(new Error("Can't reach database server at 127.0.0.1:27017"), {
    name: "PrismaClientInitializationError",
    code: "P1001",
  });

  const payload = batchFor([
    message("one"),
    message("two", "2026-12-07T09:00:00.456Z"),
    message("three", "2026-12-07T09:00:00.789Z"),
  ]);

  await expect(runBatch!(payload)).rejects.toMatchObject({ name: "PrismaClientInitializationError" });

  // Nothing resolved and nothing dropped: the batch waits for its redelivery.
  expect(payload.resolveOffset).not.toHaveBeenCalled();
  expect(rows).toHaveLength(0);
  expect(dropLines()).toBe(0);
});

it("rethrows a pool timeout, which is the database rather than the message", async () => {
  mockFailContent = "one";
  mockFailError = Object.assign(new Error("Timed out fetching a new connection from the pool"), {
    name: "PrismaClientKnownRequestError",
    code: "P2024",
  });

  const payload = batchFor([message("one")]);

  await expect(runBatch!(payload)).rejects.toMatchObject({ code: "P2024" });
  expect(payload.resolveOffset).not.toHaveBeenCalled();
  expect(dropLines()).toBe(0);
});

it("rethrows an error it cannot classify, because retrying is the safe direction", async () => {
  mockFailContent = "one";
  mockFailError = new Error("socket hang up");

  const payload = batchFor([message("one")]);

  await expect(runBatch!(payload)).rejects.toThrow("socket hang up");
  expect(payload.resolveOffset).not.toHaveBeenCalled();
  expect(dropLines()).toBe(0);
});

it("drops a message whose read the door refuses, instead of stalling on it", async () => {
  // A door-level refusal is a caller bug, not a message, but retrying it forever
  // would stall the partition behind a line that already says what is wrong.
  rows.push({
    id: "old-1",
    conversationId: "c1",
    senderId: "u1",
    senderType: "user",
    content: "are you there?",
    clientMessageId: "legacy:u1:2026-12-07T09:00:00.123Z",
    createdAt: new Date("2026-12-07T09:00:00.123Z"),
  });
  const refusal = Object.assign(
    new Error("readMessage: conversationId_clientMessageId needs conversationId and clientMessageId"),
    { name: "MessageReadValidationError" },
  );
  readMessage.mockRejectedValue(refusal);

  const payload = batchFor([
    message("are you there?"),
    message("I can pay today", "2026-12-07T09:00:00.456Z"),
  ]);

  await expect(runBatch!(payload)).resolves.toBeUndefined();
  expect(payload.resolveOffset.mock.calls.map((call: any[]) => call[0])).toEqual(["7", "8"]);
  expect(rows.map((row) => row.content)).toEqual(["are you there?", "I can pay today"]);
  expect(dropLines()).toBe(1);
});

it("still drops a message the store refuses as malformed, and keeps the batch moving", async () => {
  mockFailContent = "not a date";
  mockFailError = Object.assign(new Error("Invalid value for argument `createdAt`"), {
    name: "PrismaClientValidationError",
  });

  const payload = batchFor([
    message("not a date", "2026-12-07T09:00:00.123Z"),
    message("I can pay today", "2026-12-07T09:00:00.456Z"),
  ]);

  await expect(runBatch!(payload)).resolves.toBeUndefined();

  expect(payload.resolveOffset.mock.calls.map((call: any[]) => call[0])).toEqual(["7", "8"]);
  expect(rows.map((row) => row.content)).toEqual(["I can pay today"]);
  expect(dropLines()).toBe(1);
});

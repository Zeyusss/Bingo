// The copy a dropped message leaves, and the sweep that ends it.
//
// A message the consumer could not store used to leave one log line and nothing else: the
// payload was gone, so it could not be re-sent and "did the buyer message the seller" had no
// answer. Zeyad decided to keep a copy with a 30-day retention (2026-12-12), and this file pins
// the three things that decision depends on: the copy holds the message, the retention is fixed
// when the copy is written rather than when the sweep runs, and a copy that could not be written
// says so instead of swallowing.
const deadLetters: any[] = [];
const rows: any[] = [];
let deadLetterWriteFails = false;
let deleteFails = false;
let mockFailContent: string | null = null;
const recordJobRun = jest.fn(async (..._args: any[]) => undefined);

jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  recordJobRun: (...args: any[]) => recordJobRun(...(args as [])),
}));

jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: jest.fn(async () => undefined),
  unseenMessageKey: (senderType: string, senderId: string, createdAt: string) =>
    `${senderType}:${senderId}:${createdAt}`,
}));

jest.mock("@packages/libs/message-read", () => ({
  readMessage: jest.fn(),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: {
      create: jest.fn(async ({ data }: any) => {
        if (mockFailContent !== null && data.content === mockFailContent) {
          const error: any = new Error("a row this message points at does not exist");
          error.code = "P2003";
          throw error;
        }
        const row = { id: `m${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      }),
    },
    chat_dead_letter: {
      create: jest.fn(async ({ data }: any) => {
        if (deadLetterWriteFails) throw new Error("the dead-letter store is down");
        const row = { id: `d${deadLetters.length + 1}`, ...data };
        deadLetters.push(row);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        if (deleteFails) throw new Error("the dead-letter store is down");
        const cutoff = where.expiresAt.lt as Date;
        const gone = deadLetters.filter((row) => row.expiresAt < cutoff);
        for (const row of gone) deadLetters.splice(deadLetters.indexOf(row), 1);
        return { count: gone.length };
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
import {
  DEAD_LETTER_RETENTION_DAYS,
  deadLetterExpiry,
  deadLetterSweepRunOutcome,
  sweepDeadLetters,
  writeDeadLetter,
} from "../../apps/chatting-service/src/dead-letter";

const DAY = 24 * 60 * 60 * 1000;

const message = (content: string, createdAt = "2026-12-07T09:00:00.123Z") => ({
  conversationId: "c1",
  senderId: "u1",
  senderType: "user",
  content,
  createdAt,
});

const batchFor = (values: Buffer[], startOffset = 7) => ({
  batch: {
    messages: values.map((value, index) => ({ value, offset: String(startOffset + index) })),
  },
  resolveOffset: jest.fn(),
  heartbeat: jest.fn(async () => undefined),
  commitOffsetsIfNecessary: jest.fn(async () => undefined),
});

const asBytes = (payload: unknown) => Buffer.from(JSON.stringify(payload));

beforeAll(async () => {
  await startConsumer();
});

beforeEach(() => {
  deadLetters.length = 0;
  rows.length = 0;
  deadLetterWriteFails = false;
  deleteFails = false;
  mockFailContent = null;
  recordJobRun.mockClear();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("the copy a dropped message leaves", () => {
  it("keeps the message it could not store, with its own createdAt and a 30-day expiry", async () => {
    mockFailContent = "I paid yesterday";

    await runBatch!(batchFor([asBytes(message("I paid yesterday"))]));

    expect(deadLetters).toHaveLength(1);
    const kept = deadLetters[0];
    expect(kept.payload).toMatchObject({
      conversationId: "c1",
      content: "I paid yesterday",
      createdAt: "2026-12-07T09:00:00.123Z",
    });
    expect(kept.conversationId).toBe("c1");
    expect(kept.messageCreatedAt).toBe("2026-12-07T09:00:00.123Z");
    expect(kept.errorCode).toBe("P2003");
    // The retention is fixed when the copy is written, not when a sweep runs.
    expect(new Date(kept.expiresAt).getTime() - new Date(kept.droppedAt).getTime()).toBe(
      DEAD_LETTER_RETENTION_DAYS * DAY,
    );
  });

  it("keeps the bytes of a message it could not parse at all", async () => {
    await runBatch!(batchFor([Buffer.from("this is not json")]));

    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].payload).toEqual({ raw: "this is not json" });
    expect(deadLetters[0].errorName).toBe("SyntaxError");
  });

  // The drop path must not fail the batch for a bookkeeping miss, and it must not hide one
  // either: a swallowed catch here is the same silence the copy exists to remove.
  it("does not fail the batch when the copy cannot be written, and records that it could not", async () => {
    mockFailContent = "I paid yesterday";
    deadLetterWriteFails = true;

    await expect(runBatch!(batchFor([asBytes(message("I paid yesterday"))]))).resolves.toBeUndefined();

    expect(deadLetters).toHaveLength(0);
    const writeFailure = recordJobRun.mock.calls.find(
      (call: any[]) => call[0] === "chat_dead_letter_write" && call[1]?.status === "Failed",
    );
    expect(writeFailure).toBeTruthy();
    expect(
      (console.error as jest.Mock).mock.calls.some((call) =>
        String(call[0]).includes("could not keep a copy"),
      ),
    ).toBe(true);
  });
});

// The drop-time pin, at the write end. The case above compares two timestamps stamped by the
// same call, so it cannot tell "expires 30 days after the drop" from "expires 30 days after the
// wall clock at write time". This one hands the write a fixed drop time and asserts the absolute
// expiry, which is the only way the difference shows.
describe("the expiry the consumer actually writes", () => {
  it("stamps the expiry from the drop time it was given, not from the wall clock", async () => {
    const droppedAt = new Date("2026-12-10T22:50:24.000Z");

    await writeDeadLetter(
      {
        topic: "chat-messages",
        partition: 2,
        offset: "4711",
        message: { conversationId: "c1", createdAt: "2026-12-10T22:50:24.000Z", content: "I paid" },
        errorName: "PrismaClientKnownRequestError",
        errorCode: "P2003",
        errorText: "a row this message points at does not exist",
      },
      droppedAt,
    );

    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].droppedAt.toISOString()).toBe("2026-12-10T22:50:24.000Z");
    expect(deadLetters[0].expiresAt.toISOString()).toBe("2027-01-09T22:50:24.000Z");
  });
});

describe("the sweep that ends the copy", () => {
  it("deletes only what is past its expiry, and says how many", async () => {
    const now = new Date("2027-01-15T00:00:00.000Z");
    deadLetters.push(
      { id: "old", expiresAt: new Date("2027-01-14T23:59:59.000Z") },
      { id: "fresh", expiresAt: new Date("2027-01-15T00:00:01.000Z") },
    );

    const result = await sweepDeadLetters(now);

    expect(result).toMatchObject({ looked: true, deleted: 1 });
    expect(deadLetters.map((row) => row.id)).toEqual(["fresh"]);
    expect(deadLetterSweepRunOutcome(result)).toMatchObject({
      status: "Success",
      details: { deleted: 1 },
    });
  });

  // "Found nothing" and "could not look" are the same count and different facts.
  it("reports a sweep that could not look as Failed rather than as zero deleted", async () => {
    deleteFails = true;

    const result = await sweepDeadLetters(new Date("2027-01-15T00:00:00.000Z"));

    expect(result.looked).toBe(false);
    expect(result.error).toMatch(/dead-letter store is down/);
    expect(deadLetterSweepRunOutcome(result)).toMatchObject({
      status: "Failed",
      error: "the dead-letter store is down",
    });
  });

  it("puts the expiry exactly 30 days after the drop", () => {
    const droppedAt = new Date("2026-12-10T22:50:24.000Z");
    expect(deadLetterExpiry(droppedAt).toISOString()).toBe("2027-01-09T22:50:24.000Z");
  });
});

// The drop breaker: N consecutive message-shaped drops with no successful store
// between them rethrow, so the partition stalls instead of emptying quietly. The
// rethrow is retriable, so kafkajs restarts the consumer in this process and the
// count survives to reach the escape; a real process restart is the window this
// design leaves open, and one case here pins it. A give-up leaves the partition
// tripped rather than restoring a silent budget, so every message lost after the
// first trip has its own record.
//
// The harness is the one in chat-consumer-batch-survives.spec.ts. Each case uses its
// own partition number, because the breaker's state is per (topic, partition) in the
// module and a case must not inherit another case's count.

const rows: any[] = [];
const incrementUnseenCount = jest.fn(async () => undefined);
const readMessage = jest.fn();
const recordJobRun = jest.fn(async (_jobId: string, _run: any) => undefined);
// Set to a promise that has not settled to hold a record write open, so a case can
// see what the handler does while the write is still in flight.
let jobRunGate: Promise<void> | null = null;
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

jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: (...args: any[]) => {
    recordJobRun(...(args as [string, any]));
    return jobRunGate ?? Promise.resolve();
  },
  // scheduleJob marks a run as in flight (row 290), which the cron dashboard reads,
  // so a mock of this module has to carry these two or every registered job
  // throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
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

const message = (content: string, createdAt = "2026-12-08T09:00:00.123Z") => ({
  conversationId: "c1",
  senderId: "u1",
  senderType: "user",
  content,
  createdAt,
  clientMessageId: `cm-${content}`,
});

const batchFor = (messages: any[], partition: number, startOffset = 7) => ({
  batch: {
    topic: "chat.new_message",
    partition,
    messages: messages.map((msg, index) => ({
      value: Buffer.from(JSON.stringify(msg)),
      offset: String(startOffset + index),
    })),
  },
  resolveOffset: jest.fn(),
  heartbeat: jest.fn(async () => undefined),
  commitOffsetsIfNecessary: jest.fn(async () => undefined),
});

const storeRefusal = () =>
  Object.assign(new Error("Invalid value for argument `createdAt`"), {
    name: "PrismaClientValidationError",
  });

const lines = (needle: string) =>
  (console.error as jest.Mock).mock.calls.filter((call) => String(call[0]).includes(needle));

beforeAll(async () => {
  await startConsumer();
});

beforeEach(() => {
  rows.length = 0;
  mockFailContent = "poison";
  mockFailError = storeRefusal();
  readMessage.mockReset();
  incrementUnseenCount.mockClear();
  recordJobRun.mockClear();
  jobRunGate = null;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("rethrows once the budget of consecutive drops is spent, and does not resolve that offset", async () => {
  const partition = 0;
  const batches = [0, 1, 2, 3].map((index) =>
    batchFor([message("poison")], partition, 7 + index),
  );

  // The first three drops are inside the budget: each resolves as before.
  for (const batch of batches.slice(0, 3)) {
    await expect(runBatch!(batch)).resolves.toBeUndefined();
    expect(batch.resolveOffset).toHaveBeenCalledTimes(1);
  }

  // The fourth is one too many: the batch stalls instead of losing a fourth message.
  await expect(runBatch!(batches[3])).rejects.toThrow(/partition is stalled on purpose/);
  // The assertion that carries the behaviour: a rejection alone could come from the
  // connection path, but only the breaker leaves the offset unresolved.
  expect(batches[3].resolveOffset).not.toHaveBeenCalled();
});

it("resets the count when a message is stored, so a bad run is not the same as a bad pipeline", async () => {
  const partition = 1;
  const poison = (offset: number) => batchFor([message("poison")], partition, offset);

  await expect(runBatch!(poison(20))).resolves.toBeUndefined();
  await expect(runBatch!(poison(21))).resolves.toBeUndefined();
  mockFailContent = null;
  await expect(runBatch!(batchFor([message("ok")], partition, 22))).resolves.toBeUndefined();
  mockFailContent = "poison";
  await expect(runBatch!(poison(23))).resolves.toBeUndefined();
  await expect(runBatch!(poison(24))).resolves.toBeUndefined();

  // Four drops in total, but never three in a row: without the reset the fourth
  // would have thrown.
  expect(lines("[chat-drop-breaker] tripped")).toHaveLength(0);
});

it("gives up on the poison message after the rethrow budget, so a stall cannot become permanent", async () => {
  const partition = 2;
  const tripping = batchFor([message("poison")], partition, 30);
  // Offsets only move forward, so the budget is spent on the three messages before
  // this one and this one is the fourth.
  for (const offset of [27, 28, 29]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }

  // First rethrow: the batch is redelivered onto the same offset.
  await expect(runBatch!(tripping)).rejects.toThrow();
  // Second rethrow.
  await expect(runBatch!(tripping)).rejects.toThrow();
  // Third: the breaker gives up on this one message and lets the partition move.
  tripping.resolveOffset.mockClear();
  await expect(runBatch!(tripping)).resolves.toBeUndefined();
  expect(tripping.resolveOffset).toHaveBeenCalledWith("30");

  const gaveUp = lines("[chat-drop-breaker] gave-up");
  expect(gaveUp).toHaveLength(1);
  expect(String(gaveUp[0][0])).toContain("offset=30");
  expect(String(gaveUp[0][0])).toContain("action=dropping-this-one");
});

it("keeps the count per partition, so one partition's poison does not stall another", async () => {
  // Partition 3 spends its budget: three drops resolve, the fourth throws.
  for (const offset of [40, 41, 42]) {
    await expect(runBatch!(batchFor([message("poison")], 3, offset))).resolves.toBeUndefined();
  }
  await expect(runBatch!(batchFor([message("poison")], 3, 43))).rejects.toThrow();

  // Partition 4 has dropped nothing, so its first drop still resolves.
  const healthy = batchFor([message("poison")], 4, 50);
  await expect(runBatch!(healthy)).resolves.toBeUndefined();
  expect(healthy.resolveOffset).toHaveBeenCalledWith("50");
});

it("says which partition, which count and which message when it trips", async () => {
  const partition = 5;
  for (const offset of [60, 61, 62]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }
  await expect(runBatch!(batchFor([message("poison")], partition, 63))).rejects.toThrow();

  const tripped = lines("[chat-drop-breaker] tripped");
  expect(tripped).toHaveLength(1);
  const line = String(tripped[0][0]);
  expect(line).toContain("topic=chat.new_message");
  expect(line).toContain("partition=5");
  expect(line).toContain("consecutive=4");
  expect(line).toContain("client=cm-poison");
  expect(line).toContain("conversation=c1");
  expect(line).toContain("createdAt=2026-12-08T09:00:00.123Z");
  expect(line).toContain("error=PrismaClientValidationError");
  expect(line).toContain("action=rethrowing-not-dropping");

  // The record a person can act on: which messages, on which partition.
  expect(recordJobRun).toHaveBeenCalledTimes(1);
  const [jobId, run] = recordJobRun.mock.calls[0];
  expect(jobId).toBe("chat_message_writer");
  expect(run.status).toBe("Failed");
  expect(run.details).toMatchObject({
    topic: "chat.new_message",
    partition: 5,
    consecutiveDrops: 4,
    errorName: "PrismaClientValidationError",
    clientId: "cm-poison",
    conversationId: "c1",
  });
  expect(run.details.firstOffset).toBe("60");
  expect(run.details.lastOffset).toBe("63");
});

it("marks the rethrow retriable, with an interval of its own, so kafkajs restarts the consumer instead of the process exiting", async () => {
  const partition = 7;
  for (const offset of [90, 91, 92]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }

  const error: any = await runBatch!(batchFor([message("poison")], partition, 93)).then(
    () => null,
    (thrown) => thrown,
  );

  // These two fields are the whole of what kafkajs reads to decide whether it
  // restarts the consumer or gives up (node_modules/kafkajs/src/consumer/index.js,
  // isErrorRetriable then shouldRestart), and the CRASH handler exits the process
  // only when restart is false. Without both, every trip starts the count again.
  expect(error.retriable).toBe(true);
  expect(error.retryTime).toBe(60000);
  expect(error.code).toBe("CHAT_DROP_BREAKER_TRIPPED");
});

it("records the message it gave up on before the partition moves, so the recovery leaves a trace", async () => {
  const partition = 8;
  for (const offset of [100, 101, 102]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }

  const tripping = batchFor([message("poison")], partition, 103);
  await expect(runBatch!(tripping)).rejects.toThrow();
  await expect(runBatch!(tripping)).rejects.toThrow();
  tripping.resolveOffset.mockClear();
  await expect(runBatch!(tripping)).resolves.toBeUndefined();
  expect(tripping.resolveOffset).toHaveBeenCalledWith("103");

  // Two records for one episode: the trip, then the gave-up that ended it. The
  // second one is what a person reads to learn that the stall cleared and which
  // message it was cleared by.
  expect(recordJobRun).toHaveBeenCalledTimes(2);
  const [jobId, run] = recordJobRun.mock.calls[1];
  expect(jobId).toBe("chat_message_writer");
  expect(run.status).toBe("Failed");
  expect(run.error).toContain("gave up on offset 103");
  expect(run.details).toMatchObject({
    gaveUp: true,
    offset: "103",
    partition: 8,
    rethrows: 3,
  });
});

it("starts the count again after a real process restart, which is the window the in-memory design leaves open", async () => {
  const partition = 9;
  for (const offset of [110, 111, 112]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }
  await expect(runBatch!(batchFor([message("poison")], partition, 113))).rejects.toThrow();
  expect(lines("[chat-drop-breaker] tripped")).toHaveLength(1);

  // A deploy, an OOM or a crash: this module and its map are gone, which is not the
  // in-process restart the trip asks for.
  jest.resetModules();
  let fresh: any;
  jest.isolateModules(() => {
    fresh = require("../../apps/chatting-service/src/chat-message.consumer");
  });
  await fresh.startConsumer();

  // Same partition, fresh budget: the spiral carries on and is only bounded again
  // after three more trips. Making the count outlive the process is what closes
  // this, and it is not in this patch.
  const afterRestart = batchFor([message("poison")], partition, 120);
  await expect(runBatch!(afterRestart)).resolves.toBeUndefined();
  expect(afterRestart.resolveOffset).toHaveBeenCalledWith("120");
  expect(lines("[chat-drop-breaker] tripped")).toHaveLength(1);
});

it("waits for the trip record before it throws, so the page never shows the stall without it", async () => {
  const partition = 10;
  for (const offset of [130, 131, 132]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }

  let release!: () => void;
  jobRunGate = new Promise<void>((resolve) => (release = resolve));
  const tripping = batchFor([message("poison")], partition, 133);
  let settled = false;
  const pending = runBatch!(tripping).then(
    () => (settled = true),
    () => (settled = true),
  );

  // Everything the handler does without waiting on the record has happened by now.
  await new Promise((resolve) => setImmediate(resolve));
  expect(recordJobRun).toHaveBeenCalledTimes(1);
  expect(settled).toBe(false);

  release();
  jobRunGate = null;
  await pending;
  expect(settled).toBe(true);
});

it("waits for the give-up record before it resolves the offset it gave up on", async () => {
  const partition = 11;
  for (const offset of [140, 141, 142]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }
  const tripping = batchFor([message("poison")], partition, 143);
  await expect(runBatch!(tripping)).rejects.toThrow();
  await expect(runBatch!(tripping)).rejects.toThrow();

  let release!: () => void;
  jobRunGate = new Promise<void>((resolve) => (release = resolve));
  tripping.resolveOffset.mockClear();
  let settled = false;
  const pending = runBatch!(tripping).then(
    () => (settled = true),
    () => (settled = true),
  );

  await new Promise((resolve) => setImmediate(resolve));
  expect(recordJobRun).toHaveBeenCalledTimes(2);
  expect(tripping.resolveOffset).not.toHaveBeenCalled();
  expect(settled).toBe(false);

  release();
  jobRunGate = null;
  await pending;
  expect(tripping.resolveOffset).toHaveBeenCalledWith("143");
});

it("records every message lost after a give-up instead of going quiet for the next three", async () => {
  const partition = 12;
  for (const offset of [150, 151, 152]) {
    await expect(runBatch!(batchFor([message("poison")], partition, offset))).resolves.toBeUndefined();
  }
  const tripping = batchFor([message("poison")], partition, 153);
  await expect(runBatch!(tripping)).rejects.toThrow();
  await expect(runBatch!(tripping)).rejects.toThrow();
  tripping.resolveOffset.mockClear();
  await expect(runBatch!(tripping)).resolves.toBeUndefined();
  expect(tripping.resolveOffset).toHaveBeenCalledWith("153");
  expect(recordJobRun).toHaveBeenCalledTimes(2);

  // The pipeline is still broken, so the next message is a drop like any other. It
  // gets its own record rather than starting a fresh silent budget, and the count
  // carries on from the trip rather than from one.
  const next = batchFor([message("poison")], partition, 154);
  await expect(runBatch!(next)).rejects.toThrow();
  await expect(runBatch!(next)).rejects.toThrow();
  next.resolveOffset.mockClear();
  await expect(runBatch!(next)).resolves.toBeUndefined();
  expect(next.resolveOffset).toHaveBeenCalledWith("154");

  expect(recordJobRun).toHaveBeenCalledTimes(3);
  const [jobId, run] = recordJobRun.mock.calls[2];
  expect(jobId).toBe("chat_message_writer");
  expect(run.details).toMatchObject({ gaveUp: true, offset: "154", consecutiveDrops: 5 });
});

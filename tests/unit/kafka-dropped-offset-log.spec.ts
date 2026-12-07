// An event whose write keeps failing is retried on every pass and, at the bound, is
// committed past and never delivered again. That is the loss row 575 is about, and
// the log line is what makes it recoverable: without the offset in it the record is
// gone and nobody can say from where. So the assertion is that the line exists and
// carries the topic, the partition, the offset that was committed past, the number
// of attempts, why the park failed and the reason. The bound is MAX_WRITE_ATTEMPTS
// passes, so a case that expects a drop runs that many.
const mockConsumer = {
  connect: jest.fn(async () => {}),
  subscribe: jest.fn(async () => {}),
  run: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  commitOffsets: jest.fn(async () => {}),
};

// The dead-letter producer fails. The drop line is the last resort for an event the
// write refused AND the park could not take, so this spec holds the park down: a
// park that lands is the other path and is pinned in user-events-write-retry.spec.ts.
const mockProducer = {
  connect: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  send: jest.fn(async () => {
    throw new Error("KafkaJSRequestTimeoutException: the broker did not answer");
  }),
};

jest.mock("@packages/libs/kafka", () => ({
  __esModule: true,
  kafkaEnabled: false,
  kafka: {
    consumer: () => mockConsumer,
    producer: () => mockProducer,
    admin: () => ({
      connect: jest.fn(async () => {}),
      disconnect: jest.fn(async () => {}),
      createTopics: jest.fn(async () => true),
    }),
  },
}));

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
  // Row 860: main.ts asks which events are shop traffic, so the predicate has to be
  // the real one here - a stub would let a TypeError decide what the batch records.
  countsAsShopTraffic: jest.requireActual(
    "../../apps/kafka-service/src/services/analytics.service",
  ).countsAsShopTraffic,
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

// The bound in main.ts (MAX_WRITE_ATTEMPTS): four passes. A case that wants the drop runs them all.
const PASSES_TO_DROP = 4;
const drain = async (passes = PASSES_TO_DROP) => {
  for (let pass = 0; pass < passes; pass += 1) await processQueue();
};

const failing = (message: string) => async () => {
  throw new Error(message);
};

beforeEach(() => {
  mockConsumer.commitOffsets.mockReset();
  mockConsumer.commitOffsets.mockImplementation(async () => {});
  mockUpdateUserAnalytics.mockReset();
  mockUpdateUserAnalytics.mockImplementation(
    failing(
      "userAnalytics for user u1 was not written: 10 attempts each found the row changed by another write.",
    ),
  );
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

  // Before the bound the event is retried, not dropped: nothing is committed and
  // nothing is said to be lost.
  await drain(PASSES_TO_DROP - 1);
  expect(mockConsumer.commitOffsets).not.toHaveBeenCalled();
  expect(lines.filter((line) => line.includes("[kafka-service] dropped"))).toHaveLength(0);

  await drain(1);

  const dropped = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toContain("attempts=4")
  expect(dropped[0]).toContain("park-error=KafkaJSRequestTimeoutException");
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

const captureLines = () => {
  const lines: string[] = [];
  const spy = jest.spyOn(console, "error").mockImplementation((...args: any[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  });
  return { lines, spy };
};

it("names the committed offset, not a later one, and holds the event behind it", async () => {
  // Offset 7 keeps failing, offset 8 would succeed. 8 waits behind 7, so the drop
  // commits 8 (7 + 1) and the line says @7 is committed past it. It must not say
  // @8 or @9: those are the offsets a person would wrongly replay from. Then 8 is
  // written and committed on the next pass, as 9.
  mockUpdateUserAnalytics.mockImplementation(async (event: any) => {
    if (event.userId === "u1") throw new Error("userAnalytics for user u1 was not written: 10 attempts.");
  });
  const { lines, spy } = captureLines();

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await queue("8", { action: "add_to_cart", userId: "u2", productId: "p2", shopId: "s1" });
  await drain();

  const dropped = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toContain(`dropped ${TOPIC}:0@7:`);
  expect(dropped[0]).toContain(`${TOPIC}:0@7 is committed past it`);
  expect(dropped[0]).not.toContain("@8");
  expect(dropped[0]).not.toContain("@9");
  expect(mockConsumer.commitOffsets).toHaveBeenLastCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
  // Not yet written: it waited behind the one that failed.
  expect(mockUpdateUserAnalytics.mock.calls.filter(([e]: any[]) => e.userId === "u2")).toHaveLength(0);

  await drain(1);
  expect(mockUpdateUserAnalytics.mock.calls.filter(([e]: any[]) => e.userId === "u2")).toHaveLength(1);
  expect(mockConsumer.commitOffsets).toHaveBeenLastCalledWith([
    { topic: TOPIC, partition: 0, offset: "9" },
  ]);

  spy.mockRestore();
});

// Prisma's own shape: it starts with a newline and runs to several lines, with the
// line that says what went wrong last. Measured: P2002 is 359 characters over nine
// lines and its first character is "\n".
const prismaFailure = () =>
  Object.assign(
    new Error(
      "\nInvalid `prisma.shopAnalytics.create()` invocation in\n" +
        "/apps/kafka-service/src/main.ts:250:20\n\n" +
        "Unique constraint failed on the constraint: `shopId_userId`",
    ),
    { code: "P2002" },
  );

it("keeps the reason to one trimmed line, capped at 200 characters", async () => {
  mockUpdateUserAnalytics.mockImplementation(async () => {
    // A code on it, because the ordering is the property: appended after the trim,
    // the code survives a message that is longer than the budget, and appended
    // before it, the code is the thing that gets cut off.
    throw Object.assign(new Error(`${"x".repeat(300)}\nsecond line that must not appear`), {
      code: "P2034",
    });
  });
  const { lines, spy } = captureLines();

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await drain();

  const dropped = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).not.toContain("\n");
  expect(dropped[0]).not.toContain("second line");
  expect(dropped[0]).toContain(`reason=${"x".repeat(200)}...`);
  expect(dropped[0]).not.toContain("x".repeat(201));
  // Row 679: the code is what an operator triages with, so it is appended after the
  // trim and is still there when the message itself was cut.
  expect(dropped[0]).toContain(`reason=${"x".repeat(200)}... (P2034)`);

  spy.mockRestore();
});

it("reports the first line a Prisma failure actually has, not \"no message\"", async () => {
  mockUpdateUserAnalytics.mockImplementation(async () => {
    throw prismaFailure();
  });
  const { lines, spy } = captureLines();

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await drain();

  const dropped = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropped).toHaveLength(1);
  // Row 679, reopened: Prisma's message begins with a newline, so a first-line rule
  // reported "no message (P2002)" - eighteen bytes about the failure instead of the
  // one line that names it.
  expect(dropped[0]).toContain("reason=Invalid `prisma.shopAnalytics.create()` invocation in");
  expect(dropped[0]).toContain("(P2002)");
  expect(dropped[0]).not.toContain("reason=no message");

  spy.mockRestore();
});

it("says no message when the error has none", async () => {
  mockUpdateUserAnalytics.mockImplementation(async () => {
    throw new Error("");
  });
  const { lines, spy } = captureLines();

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await drain();

  const dropped = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toContain("reason=no message");

  spy.mockRestore();
});

it("does not print a commit error, or lose the batch, when printing a drop line throws", async () => {
  mockUpdateUserAnalytics.mockImplementation(async () => {
    throw new Error("userAnalytics for user u1 was not written: 10 attempts.");
  });
  const lines: string[] = [];
  const spy = jest.spyOn(console, "error").mockImplementation((...args: any[]) => {
    const line = args.map((arg) => String(arg)).join(" ");
    lines.push(line);
    if (line.includes("[kafka-service] dropped")) throw new Error("log sink broke");
  });

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await drain(PASSES_TO_DROP - 1);
  await expect(processQueue()).resolves.toBeUndefined();

  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
  expect(lines.filter((line) => line.includes("Error committing"))).toHaveLength(0);

  spy.mockRestore();
});

it("trims whitespace around the reason", async () => {
  mockUpdateUserAnalytics.mockImplementation(async () => {
    throw new Error("   padded message   ");
  });
  const { lines, spy } = captureLines();

  await queue("7", { action: "add_to_cart", userId: "u1", productId: "p1", shopId: "s1" });
  await drain();

  const dropped = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toContain("reason=padded message");
  expect(dropped[0].endsWith("padded message")).toBe(true);

  spy.mockRestore();
});

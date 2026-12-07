// Row 137: the batch commits after the events are handled, but each event's
// failure was swallowed before the commit - twice over. The handlers in
// analytics.service caught their own errors and returned, so the batch's catch
// at main.ts never saw a failed write at all, and the offset moved past an event
// that was never stored. A logged error is not a retry.
//
// The harm as an action: a buyer's product_view beacon is published, the
// userAnalytics write fails once (a write conflict, a store restart), and the
// event is gone for good - one attempt, offset committed past it, nothing
// redelivers it because Kafka believes it was handled.
//
// What the assertions pin, in order: the write is attempted again on the next
// pass; nothing in that partition is committed past the event that failed; and
// an event the store refuses for good is abandoned after a bounded number of
// attempts with its topic, partition and offset in the log, rather than
// silently at the first one.

const mockConsumer = {
  connect: jest.fn(async () => {}),
  subscribe: jest.fn(async () => {}),
  run: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  commitOffsets: jest.fn(async () => {}),
};

// Row 575: the dead-letter destination. An event past the retry bound is written
// here before its offset is committed past, so what it holds is the assertion
// that the event is findable and not merely counted.
const deadLetters: Array<{ topic: string; messages: any[] }> = [];
let deadLetterSendFails = 0;
const mockProducer = {
  connect: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  send: jest.fn(async (record: { topic: string; messages: any[] }) => {
    if (deadLetterSendFails > 0) {
      deadLetterSendFails -= 1;
      throw new Error("KafkaJSRequestTimeoutException: the broker did not answer");
    }
    deadLetters.push(record);
  }),
};
const mockAdmin = {
  connect: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  createTopics: jest.fn(async () => true),
};

jest.mock("@packages/libs/kafka", () => ({
  __esModule: true,
  kafkaEnabled: false,
  kafka: {
    consumer: () => mockConsumer,
    producer: () => mockProducer,
    admin: () => mockAdmin,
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

// The real handlers are under test here - a mock of analytics.service would let
// the batch look fixed while the service still swallowed the error. What fails
// is the store.
const store = { failWrites: 0, attempts: 0, writes: 0, errorCode: "", errorMessage: "" };

// A store failure as Prisma reports one: a message an operator can read and a code
// that says whether it can be retried. Row 679 is about the code surviving to the
// log line, so the fake has to be able to carry one.
const writeConflict = () => {
  const error: any = new Error(store.errorMessage || "WriteConflict: the write was aborted");
  if (store.errorCode) error.code = store.errorCode;
  return error;
};

// Prisma's own shape, which is what the parked record has to survive: a leading
// newline, several lines, and the line that says what went wrong at the end.
//
// P2025 and not P2002: the user-analytics merge treats a P2002 from the store as "the
// row appeared, try the update instead" and loops on it (user-analytics-actions.ts),
// so a P2002 never reaches this path from here. A row that is not there does.
const PRISMA_P2025 =
  "\nInvalid `prisma.userAnalytics.updateMany()` invocation in\n" +
  "/apps/kafka-service/src/main.ts:250:20\n\n" +
  "An operation failed because it depends on one or more records that were required " +
  "but not found. No record was found for an update.";

// The shop side, stateful on purpose: whether a retried visit is counted twice
// depends on the unique-visitor row that guards the increment, and a store that
// forgot its rows could not tell a double count from a correct one.
const shop = {
  visitors: new Map<string, any>(),
  analytics: new Map<string, any>(),
  analyticsWrites: 0,
  failVisitorWrites: 0,
  failAnalyticsWrites: 0,
};

// The buyer's row, stateful on purpose. The write is a compare-and-swap now
// (packages/utils/user-analytics-actions, row 576), so the fake has to answer the
// two calls that make it: `create` when the row is absent, and `updateMany`
// filtered on the row that was read. A fake that always answered "written" could
// not tell a retry from a duplicate, and one that ignored the filter could not
// tell a lost write from a kept one.
const buyers = new Map<string, { actions: any[]; updatedAt: number }>();
const sameActions = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

jest.mock("@packages/libs/prisma", () => {
  const { applyShopStats } = require("./shop-stats-fake");
  return {
  __esModule: true,
  default: {
    userAnalytics: {
      findUnique: jest.fn(async ({ where }: any) => {
        const row = buyers.get(where.userId);
        return row ? { actions: row.actions, updatedAt: new Date(row.updatedAt) } : null;
      }),
      create: jest.fn(async ({ data }: any) => {
        store.attempts += 1;
        if (store.failWrites > 0) {
          store.failWrites -= 1;
          throw writeConflict();
        }
        store.writes += 1;
        buyers.set(data.userId, {
          actions: Array.isArray(data.actions) ? data.actions : [],
          updatedAt: Date.now(),
        });
        return {};
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        store.attempts += 1;
        if (store.failWrites > 0) {
          store.failWrites -= 1;
          throw writeConflict();
        }
        const row = buyers.get(where.userId);
        if (!row) return { count: 0 };
        if (where.updatedAt && row.updatedAt !== new Date(where.updatedAt).getTime()) {
          return { count: 0 };
        }
        if (where.actions && !sameActions(where.actions.equals, row.actions)) {
          return { count: 0 };
        }
        row.actions = data.actions;
        row.updatedAt = row.updatedAt + 1;
        store.writes += 1;
        return { count: 1 };
      }),
    },
    productAnalytics: {
      upsert: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    shopAnalytics: {
      // Row 428: the maps are incremented by one `update` command, so the fake has to
      // answer the two calls the write makes - create for an absent row, and the
      // command itself - or a retried increment could not be told from a double count.
      findUnique: jest.fn(async ({ where }: any) => shop.analytics.get(where.shopId) ?? null),
      create: jest.fn(async ({ data }: any) => {
        if (shop.failAnalyticsWrites > 0) {
          shop.failAnalyticsWrites -= 1;
          throw writeConflict();
        }
        shop.analyticsWrites += 1;
        const row = { ...data, updatedAt: Date.now() };
        shop.analytics.set(data.shopId, row);
        return row;
      }),
    },
    // The increment (row 428) is one `update` command on the client, applied to the
    // row the same way Mongo would. The failure injection stays: the retry cases are
    // about a write that throws, and the increment is now the write.
    $runCommandRaw: jest.fn(async (command: any) => {
      if (shop.failAnalyticsWrites > 0) {
        shop.failAnalyticsWrites -= 1;
        throw writeConflict();
      }
      // The rows are written back after the command: the writer upserts, so a
      // command can create the row, and a fake that applied it to a throwaway copy
      // would lose it and report every later visit against no row at all.
      const rows = Array.from(shop.analytics.values());
      const applied = applyShopStats(rows, command);
      if (applied.n > 0) {
        shop.analyticsWrites += 1;
        for (const row of rows) shop.analytics.set(row.shopId, row);
      }
      return applied;
    }),
    // The visitor create is the arbiter of who is new (row 556, packages/utils/
    // record-shop-visitor): the first create for a (shop, user) pair inserts and
    // answers "new", a second one collides on the unique index with P2002 and
    // refreshes the row. The fake answers those two calls, so a retried visit
    // after a failed create is told apart from a repeat visit.
    uniqueShopVisitors: {
      create: jest.fn(async ({ data }: any) => {
        if (shop.failVisitorWrites > 0) {
          shop.failVisitorWrites -= 1;
          throw writeConflict();
        }
        const key = `${data.shopId}:${data.userId}`;
        if (shop.visitors.has(key)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        shop.visitors.set(key, { ...data });
        return data;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const { shopId, userId } = where.shopId_userId;
        const key = `${shopId}:${userId}`;
        const row = shop.visitors.get(key);
        if (!row) throw new Error("Record to update not found");
        shop.visitors.set(key, { ...row, ...data });
        return shop.visitors.get(key);
      }),
    },
  },
  };
});

// MAX_WRITE_ATTEMPTS in main.ts: the passes after which an event is parked.
const PASSES_TO_BOUND = 4;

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
  mockProducer.send.mockClear();
  deadLetters.length = 0;
  deadLetterSendFails = 0;
  store.failWrites = 0;
  store.attempts = 0;
  store.writes = 0;
  store.errorCode = "";
  store.errorMessage = "";
  buyers.clear();
  shop.visitors.clear();
  shop.analytics.clear();
  shop.analyticsWrites = 0;
  shop.failVisitorWrites = 0;
  shop.failAnalyticsWrites = 0;
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const event = (offset: string, productId: string) => ({
  topic: TOPIC,
  partition: 0,
  message: {
    value: Buffer.from(
      JSON.stringify({ action: "product_view", userId: "u1", productId, shopId: "s1" }),
    ),
    offset,
  },
});

it("retries a failed write on the next pass instead of committing past it", async () => {
  store.failWrites = 1;
  await queueKafkaMessage(event("7", "p1"));

  await processQueue();

  // The first pass wrote nothing and committed nothing: the offset stays behind
  // the event, so Kafka redelivers it if this process dies here.
  expect(store.writes).toBe(0);
  expect(mockConsumer.commitOffsets).not.toHaveBeenCalled();

  await processQueue();

  expect(store.writes).toBe(1);
  // One entry, not two: the retry re-ran the merge, and the merge is what decides
  // whether a second run is a duplicate.
  expect(buyers.get("u1")?.actions).toHaveLength(1);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
});

it("holds back the events behind a failed one in the same partition", async () => {
  store.failWrites = 1;
  await queueKafkaMessage(event("7", "p1"));
  await queueKafkaMessage(event("8", "p2"));

  await processQueue();

  // Committing 9 here would skip 7 for good; 8 must wait with it.
  expect(store.writes).toBe(0);
  expect(mockConsumer.commitOffsets).not.toHaveBeenCalled();

  await processQueue();

  expect(store.writes).toBe(2);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "9" },
  ]);
});

it("parks an event the store keeps refusing, and names where it went", async () => {
  store.failWrites = 1_000;
  store.errorCode = "P2025";
  store.errorMessage = PRISMA_P2025;
  await queueKafkaMessage(event("7", "p1"));

  for (let pass = 0; pass < PASSES_TO_BOUND; pass += 1) {
    await processQueue();
  }

  // Four passes, not one and not forty: a held partition is the cost of each one,
  // so the bound is seconds. The count is pinned as much as the loss.
  expect(store.attempts).toBe(4);

  // Then the event is in the dead-letter topic - the payload as it arrived, with
  // where it came from and why it failed - before the offset moves past it. A
  // log line alone would say a loss happened without leaving the thing lost.
  expect(deadLetters).toHaveLength(1);
  expect(deadLetters[0].topic).toBe("users-events-dead-letter");
  const parked = deadLetters[0].messages[0];
  expect(JSON.parse(parked.value)).toMatchObject({
    action: "product_view",
    userId: "u1",
    productId: "p1",
  });
  expect(parked.headers["x-origin-topic"]).toBe(TOPIC);
  expect(parked.headers["x-origin-partition"]).toBe("0");
  expect(parked.headers["x-origin-offset"]).toBe("7");
  expect(parked.headers["x-attempts"]).toBe("4");
  // Row 679: the parked record outlives the log line, so it gets the whole message at
  // its own budget - the constraint line included, which is the part a person reading
  // it days later needs - with the code on the end.
  const reason = parked.headers["x-reason"];
  expect(reason).toContain("Invalid `prisma.userAnalytics.updateMany()` invocation in");
  expect(reason).toContain("No record was found for an update.");
  expect(reason.endsWith("(P2025)")).toBe(true);
  expect(reason).not.toContain("\n");
  expect(reason).not.toContain("no message");

  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
  // The line that names the loss, written after the commit that made it permanent
  // and carrying the offset a person needs to find the record again.
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("parked users-events:0@7 in users-events-dead-letter"),
    expect.anything(),
  );
});

it("drops an event it cannot park and moves the partition on, never holding it", async () => {
  store.failWrites = 1_000;
  deadLetterSendFails = 1_000;
  await queueKafkaMessage(event("7", "p1"));
  await queueKafkaMessage(event("8", "p2"));

  // Inside the bound the partition is held: nothing is committed.
  for (let pass = 0; pass < PASSES_TO_BOUND - 1; pass += 1) await processQueue();
  expect(mockConsumer.commitOffsets).not.toHaveBeenCalled();

  await processQueue();

  // The park failed and there is nowhere left to put the event, so the offset moves
  // past it - that is the whole of the cost, not a stalled partition - and the line
  // that names the loss carries the offset, the park failure and the write's reason.
  expect(deadLetters).toHaveLength(0);
  expect(mockConsumer.commitOffsets).toHaveBeenLastCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
  const lines = (console.error as jest.Mock).mock.calls.map((call) => String(call[0]));
  const dropLines = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropLines).toHaveLength(1);
  expect(dropLines[0]).toContain("dropped users-events:0@7:");
  expect(dropLines[0]).toContain("users-events:0@7 is committed past it");
  expect(dropLines[0]).toContain("attempts=4");
  expect(dropLines[0]).toContain("park-error=KafkaJSRequestTimeoutException");
  expect(dropLines[0]).toContain("reason=WriteConflict");
  // No code on this error, so none is invented for it.
  expect(dropLines[0]).not.toContain("(undefined)");

  // The event behind it was held, not skipped, and is processed on the next pass.
  store.failWrites = 0;
  await processQueue();
  expect(store.writes).toBe(1);
  expect(mockConsumer.commitOffsets).toHaveBeenLastCalledWith([
    { topic: TOPIC, partition: 0, offset: "9" },
  ]);
});

it("drops, and does not hold, when the park fails only once", async () => {
  store.failWrites = 1_000;
  deadLetterSendFails = 1;
  await queueKafkaMessage(event("7", "p1"));

  for (let pass = 0; pass < PASSES_TO_BOUND; pass += 1) await processQueue();

  // One failed park is enough to drop: there is no second park attempt, because a
  // retried park is how a broken dead-letter path becomes a permanent stall.
  expect(deadLetters).toHaveLength(0);
  expect(mockProducer.send).toHaveBeenCalledTimes(1);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
  await processQueue();
  expect(mockConsumer.commitOffsets).toHaveBeenCalledTimes(1);
});

it("creates the dead-letter topic when it is missing, then parks once", async () => {
  store.failWrites = 1_000;
  mockProducer.send.mockImplementationOnce(async () => {
    throw new Error("UNKNOWN_TOPIC_OR_PARTITION: This server does not host this topic-partition");
  });
  await queueKafkaMessage(event("7", "p1"));

  for (let pass = 0; pass < PASSES_TO_BOUND; pass += 1) {
    await processQueue();
  }

  expect(mockAdmin.createTopics).toHaveBeenCalledTimes(1);
  expect(mockAdmin.createTopics).toHaveBeenCalledWith(
    expect.objectContaining({
      topics: [
        expect.objectContaining({
          topic: "users-events-dead-letter",
          // Set at creation, because Kafka ignores topic configs for a topic that
          // already exists: a dropped setting here is a topic that keeps parks for
          // the broker's default retention and nobody notices until they are gone.
          configEntries: [
            { name: "retention.ms", value: "2592000000" },
            { name: "cleanup.policy", value: "delete" },
          ],
        }),
      ],
    }),
  );
  expect(deadLetters).toHaveLength(1);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
});

const shopVisit = (offset: string, userId: string) => ({
  topic: TOPIC,
  partition: 0,
  message: {
    value: Buffer.from(JSON.stringify({ action: "shop_visit", userId, shopId: "shop-1" })),
    offset,
  },
});

// The unique-visitor row is the increment's own guard: the handler reads it at
// the top and only increments when the buyer was not already there. That is what
// makes the increment safe to retry - and it is a property of this code, not of
// the database, so it is pinned here.
it("records the visitor when their row's write fails once", async () => {
  shop.failVisitorWrites = 1;
  await queueKafkaMessage(shopVisit("7", "u1"));

  await processQueue();
  await processQueue();

  // The row exists, so this buyer is not counted again on their next visit.
  expect(shop.visitors.size).toBe(1);
  expect(shop.analytics.get("shop-1").totalVisitors).toBe(1);
  expect(shop.analyticsWrites).toBe(1);
});

it("counts one buyer once, however many times they visit", async () => {
  await queueKafkaMessage(shopVisit("7", "u1"));
  await processQueue();
  await queueKafkaMessage(shopVisit("8", "u1"));
  await processQueue();

  expect(shop.visitors.size).toBe(1);
  expect(shop.analytics.get("shop-1").totalVisitors).toBe(1);
});

it("undercounts, deliberately, when the shop document's own write fails", async () => {
  // The visitor row landed, so the retry reads isNewVisitor false and the
  // increment never runs: this visit is missing from totalVisitors. It is the
  // same on the tree before this patch, and it is pinned so a later change cannot
  // turn the undercount into a double count.
  shop.analytics.set("shop-1", { shopId: "shop-1", totalVisitors: 5 });
  shop.failAnalyticsWrites = 1;
  await queueKafkaMessage(shopVisit("7", "u1"));

  await processQueue();
  await processQueue();

  expect(shop.visitors.size).toBe(1);
  expect(shop.analytics.get("shop-1").totalVisitors).toBe(5);
});

it("carries the driver's error code in the drop line, so a retryable failure is not read as a schema fault", async () => {
  store.failWrites = 1_000;
  store.errorCode = "P2034";
  deadLetterSendFails = 1_000;
  await queueKafkaMessage(event("7", "p1"));

  for (let pass = 0; pass < PASSES_TO_BOUND; pass += 1) await processQueue();

  const lines = (console.error as jest.Mock).mock.calls.map((call) => String(call[0]));
  const dropLines = lines.filter((line) => line.includes("[kafka-service] dropped"));
  expect(dropLines).toHaveLength(1);

  // Row 679, the assertion that carries the fix. "WriteConflict" says what happened
  // and nothing about whether it can be retried: P2034 is a write conflict worth
  // retrying, P2025 is a row that is not there, P2002 a duplicate, and an operator
  // reading the message alone cannot tell them apart. Row 643 counts these lines by
  // reason, so the code is also what makes that count mean anything.
  expect(dropLines[0]).toContain("reason=WriteConflict: the write was aborted (P2034)");
});

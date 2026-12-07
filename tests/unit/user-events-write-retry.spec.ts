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

// The real handlers are under test here - a mock of analytics.service would let
// the batch look fixed while the service still swallowed the error. What fails
// is the store.
const store = { failWrites: 0, attempts: 0, writes: 0 };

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

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    userAnalytics: {
      findUnique: jest.fn(async () => ({ actions: [] })),
      upsert: jest.fn(async () => {
        store.attempts += 1;
        if (store.failWrites > 0) {
          store.failWrites -= 1;
          throw new Error("WriteConflict: the write was aborted");
        }
        store.writes += 1;
        return {};
      }),
    },
    productAnalytics: {
      upsert: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    shopAnalytics: {
      findUnique: jest.fn(async ({ where }: any) => shop.analytics.get(where.shopId) ?? null),
      upsert: jest.fn(async ({ where, update, create }: any) => {
        if (shop.failAnalyticsWrites > 0) {
          shop.failAnalyticsWrites -= 1;
          throw new Error("WriteConflict: the write was aborted");
        }
        shop.analyticsWrites += 1;
        const existing = shop.analytics.get(where.shopId);
        if (!existing) {
          const row = { shopId: where.shopId, ...create };
          shop.analytics.set(where.shopId, row);
          return row;
        }
        for (const [key, value] of Object.entries(update ?? {})) {
          const increment = (value as any)?.increment;
          if (typeof increment === "number") {
            existing[key] = (existing[key] ?? 0) + increment;
          } else {
            existing[key] = value;
          }
        }
        return existing;
      }),
    },
    uniqueShopVisitors: {
      findUnique: jest.fn(async ({ where }: any) => {
        const { shopId, userId } = where.shopId_userId;
        return shop.visitors.get(`${shopId}:${userId}`) ?? null;
      }),
      upsert: jest.fn(async ({ where, create }: any) => {
        if (shop.failVisitorWrites > 0) {
          shop.failVisitorWrites -= 1;
          throw new Error("WriteConflict: the write was aborted");
        }
        const { shopId, userId } = where.shopId_userId;
        const row = { shopId, userId, ...create };
        shop.visitors.set(`${shopId}:${userId}`, row);
        return row;
      }),
    },
  },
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
  store.failWrites = 0;
  store.attempts = 0;
  store.writes = 0;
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

it("abandons an event the store keeps refusing, and names its offset", async () => {
  store.failWrites = 1_000;
  await queueKafkaMessage(event("7", "p1"));

  for (let pass = 0; pass < 40; pass += 1) {
    await processQueue();
  }

  // Forty passes, not one: the harm is the count as much as the loss.
  expect(store.attempts).toBe(40);
  // Then the partition moves on, and the record of what was dropped carries the
  // offset a person needs to find it.
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("abandoning users-events:0@7"),
    expect.anything(),
  );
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

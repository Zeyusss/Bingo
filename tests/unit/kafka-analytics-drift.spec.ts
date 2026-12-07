// A product or shop counter that cannot be written is not retried: the batch
// commits its offsets anyway, so the number is low for good. It used to be one
// console line per event, which nobody reads and which leaves no way to know how
// much drifted. The drain now says how many events of the batch it could not
// record, once, on the log stream a person actually reads.
const mockConsumer = {
  connect: jest.fn(async () => {}),
  subscribe: jest.fn(async () => {}),
  run: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  commitOffsets: jest.fn(async () => {}),
};

jest.mock("@packages/libs/kafka", () => ({
  __esModule: true,
  kafkaEnabled: true,
  kafka: { consumer: () => mockConsumer },
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  installGracefulShutdown: jest.fn(),
  scheduleJob: jest.fn(),
}));

const mockLogger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => mockLogger,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    productAnalytics: { upsert: jest.fn(), updateMany: jest.fn() },
    shopAnalytics: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn(), upsert: jest.fn() },
    uniqueShopVisitors: { findUnique: jest.fn(), upsert: jest.fn() },
    users: { findFirst: jest.fn() },
  },
}));

jest.mock("@packages/utils/user-analytics-actions", () => ({
  mergeUserAnalyticsAction: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";

const db = prisma as any;
const TOPIC = "users-events";

let queueKafkaMessage: (args: any) => Promise<void>;
let processQueue: () => Promise<void>;

beforeAll(() => {
  process.env.DATABASE_URL = "mongodb://example.invalid/test";
  process.env.INTERNAL_SERVICE_TOKEN = "test-token";
  jest.useFakeTimers();
  const main = require("../../apps/kafka-service/src/main");
  queueKafkaMessage = main.queueKafkaMessage;
  processQueue = main.processQueue;
});

afterAll(() => jest.useRealTimers());

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

const view = (offset: string, productId: string) => ({
  topic: TOPIC,
  partition: 0,
  message: {
    value: Buffer.from(JSON.stringify({ action: "product_view", productId, userId: "u1" })),
    offset,
  },
});

it("says how much of the batch it could not record, once", async () => {
  db.productAnalytics.upsert.mockRejectedValue(new Error("write conflict"));
  await queueKafkaMessage(view("1", "p1"));
  await queueKafkaMessage(view("2", "p2"));

  await processQueue();

  expect(mockLogger.error).toHaveBeenCalledTimes(1);
  const said = String(mockLogger.error.mock.calls[0][0]);
  // How many, out of how many, and what it costs: the counters stay low and
  // nothing will correct them.
  expect(said).toContain("2 of 2");
  expect(said).toContain("not recorded");
  expect(said).toContain("low by that many");
  // The batch still commits: a redelivery would re-count the events that landed.
  expect(mockConsumer.commitOffsets).toHaveBeenCalledTimes(1);
});

it("counts a shop visit whose unique-visitor write failed, and still counts the visit", async () => {
  db.uniqueShopVisitors.findUnique.mockResolvedValue(null);
  db.uniqueShopVisitors.upsert.mockRejectedValue(new Error("write conflict"));
  db.shopAnalytics.findUnique.mockResolvedValue(null);
  db.shopAnalytics.create.mockResolvedValue({});
  await queueKafkaMessage({
    topic: TOPIC,
    partition: 0,
    message: {
      value: Buffer.from(JSON.stringify({ action: "shop_visit", shopId: "s1", userId: "u1" })),
      offset: "4",
    },
  });

  await processQueue();

  // The visit itself is still recorded: the visitor row failing must not cost
  // the shop the visit.
  expect(db.shopAnalytics.create).toHaveBeenCalled();
  expect(mockLogger.error).toHaveBeenCalledTimes(1);
  expect(String(mockLogger.error.mock.calls[0][0])).toContain("1 of 1");
});

it("says nothing when the batch was recorded", async () => {
  db.productAnalytics.upsert.mockResolvedValue({});
  await queueKafkaMessage(view("3", "p1"));

  await processQueue();

  expect(mockLogger.error).not.toHaveBeenCalled();
});

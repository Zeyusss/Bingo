// Row 643: the merge can only tell a record delivered again from a buyer's second
// look at the same product if the batch hands it the record's identity. This spec
// is that hand-off - every event queued off the topic carries
// `topic:partition:offset`, set by the consumer rather than read off the payload,
// and the same record delivered again carries the same string. What the merge does
// with it is pinned in tests/unit/user-analytics-actions.spec.ts.
const mockConsumer = {
  connect: jest.fn(async () => {}),
  subscribe: jest.fn(async () => {}),
  run: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  commitOffsets: jest.fn(async () => {}),
};

const mockProducer = {
  connect: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  send: jest.fn(async () => {}),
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

jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({
    info: jest.fn(async () => {}),
    warning: jest.fn(async () => {}),
    error: jest.fn(async () => {}),
    debug: jest.fn(async () => {}),
  }),
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  installGracefulShutdown: jest.fn(),
  scheduleJob: jest.fn(),
}));

// The handlers are stubbed: what is under test is the event they are handed.
const mockUpdateUserAnalytics = jest.fn(async () => {});
const mockUpdateShopAnalytics = jest.fn(async () => {});
jest.mock("../../apps/kafka-service/src/services/analytics.service", () => ({
  __esModule: true,
  updateUserAnalytics: (...args: any[]) => mockUpdateUserAnalytics(...(args as [])),
  updateShopAnalytics: (...args: any[]) => mockUpdateShopAnalytics(...(args as [])),
  countsAsShopTraffic: () => false,
}));

import { ANALYTICS_ORIGIN_FIELD } from "../../packages/utils/user-analytics-actions";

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

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUpdateUserAnalytics.mockImplementation(async () => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const view = (offset: string, productId: string, partition = 0) => ({
  topic: TOPIC,
  partition,
  message: {
    value: Buffer.from(JSON.stringify({ action: "product_view", userId: "u1", productId })),
    offset,
  },
});

const handedOver = () => mockUpdateUserAnalytics.mock.calls.map((call: any[]) => call[0]);

it("hands the merge the broker record each event came from", async () => {
  await queueKafkaMessage(view("7", "p1"));
  await processQueue();

  const handed = handedOver();
  expect(handed).toHaveLength(1);
  expect(handed[0][ANALYTICS_ORIGIN_FIELD]).toBe("users-events:0:7");
});

it("gives a record delivered again the identity it had the first time", async () => {
  // The redelivery after a failed commit arrives as the same partition and offset,
  // which is what makes the two strings equal - and the merge's reason for not
  // appending the view a second time.
  await queueKafkaMessage(view("7", "p1"));
  await processQueue();
  await queueKafkaMessage(view("7", "p1"));
  await processQueue();

  const handed = handedOver();
  expect(handed).toHaveLength(2);
  expect(handed[0][ANALYTICS_ORIGIN_FIELD]).toBe("users-events:0:7");
  expect(handed[1][ANALYTICS_ORIGIN_FIELD]).toBe(handed[0][ANALYTICS_ORIGIN_FIELD]);
});

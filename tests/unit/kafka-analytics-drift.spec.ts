// Row 638: an event the batch gives up on is an event whose analytics are low for
// good. A failed write used to be one console line per event, which nobody reads and
// which leaves no way to know how much drifted, so the batch now says how many of how
// many, once, on the log stream the admin loggers page reads - and says which of them
// can still be replayed from the dead-letter topic and which are named only in a drop
// line.
//
// The count is driven here through both ways an event can be given up on: parked, and
// dropped when the park itself fails. An event that fails once and lands on the retry
// is not drift, and a batch where everything landed says nothing.
const mockConsumer = {
  connect: jest.fn(async () => {}),
  subscribe: jest.fn(async () => {}),
  run: jest.fn(async () => {}),
  disconnect: jest.fn(async () => {}),
  commitOffsets: jest.fn(async () => {}),
};

// The dead-letter destination, so a park can be made to land or fail.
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

// main.ts builds this logger at import time, and the logger module constructs a Kafka
// producer the moment it is loaded. The count is what is under test, so the logger is
// faked and its calls are the assertions.
const mockLogger = {
  info: jest.fn(async () => {}),
  warning: jest.fn(async () => {}),
  error: jest.fn(async (_line: string) => {}),
  debug: jest.fn(async () => {}),
};
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => mockLogger,
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  installGracefulShutdown: jest.fn(),
  scheduleJob: jest.fn(),
}));

// The store is not what this spec is about: the write's failure is. Both handlers
// throw, which is the contract the batch relies on (row 137), so what is exercised
// here is the batch's own counting and reporting.
const mockUpdateUserAnalytics = jest.fn(async () => {});
const mockUpdateShopAnalytics = jest.fn(async () => {});
jest.mock("../../apps/kafka-service/src/services/analytics.service", () => ({
  __esModule: true,
  // Row 860: main.ts asks which events are shop traffic, so the predicate has to be
  // the real one here - a stub would let a TypeError decide what the batch records.
  countsAsShopTraffic: jest.requireActual(
    "../../apps/kafka-service/src/services/analytics.service",
  ).countsAsShopTraffic,
  updateUserAnalytics: (...args: any[]) => mockUpdateUserAnalytics(...(args as [])),
  updateShopAnalytics: (...args: any[]) => mockUpdateShopAnalytics(...(args as [])),
}));

const TOPIC = "users-events";
// MAX_WRITE_ATTEMPTS in main.ts: the pass on which an event stops being retried.
const PASSES_TO_BOUND = 4;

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
  deadLetters.length = 0;
  deadLetterSendFails = 0;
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

const drain = async (passes = PASSES_TO_BOUND) => {
  for (let pass = 0; pass < passes; pass += 1) await processQueue();
};

const driftLines = () =>
  mockLogger.error.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.includes("not recorded"));

it("says how many of the batch it could not record, and where they went", async () => {
  mockUpdateUserAnalytics.mockImplementation(async () => {
    throw new Error("WriteConflict: the write was aborted");
  });
  await queueKafkaMessage(view("7", "p1"));

  // Inside the bound nothing is said: the event is still coming back.
  await drain(PASSES_TO_BOUND - 1);
  expect(driftLines()).toHaveLength(0);

  await drain(1);

  // Once, with an amount, and naming where the record can still be found.
  expect(driftLines()).toHaveLength(1);
  expect(driftLines()[0]).toContain("1 of 1");
  expect(driftLines()[0]).toContain("parked in users-events-dead-letter");
  expect(driftLines()[0]).toContain("low by 1");
  expect(deadLetters).toHaveLength(1);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
});

it("counts an event it dropped as not recorded too", async () => {
  mockUpdateUserAnalytics.mockImplementation(async () => {
    throw new Error("WriteConflict: the write was aborted");
  });
  deadLetterSendFails = 1_000;
  await queueKafkaMessage(view("7", "p1"));

  await drain();

  expect(deadLetters).toHaveLength(0);
  expect(driftLines()).toHaveLength(1);
  expect(driftLines()[0]).toContain("1 of 1");
  expect(driftLines()[0]).toContain("dropped with no park");
  // The drop line still names the offset; the count is the summary, not a substitute.
  const said = (console.error as jest.Mock).mock.calls.map((call) => String(call[0]));
  expect(said.filter((line) => line.includes("[kafka-service] dropped"))).toHaveLength(1);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
});

it("counts only the events it gave up on, not the ones that landed", async () => {
  // Both events are in the same pass, one on each partition so neither waits behind
  // the other: p1 never lands and is parked on the fourth pass, p2 fails three times
  // and lands on that same pass. The batch that gives up on one records the other,
  // so the count is 1 of 2 and not 1 of 1.
  let p2Attempts = 0;
  mockUpdateUserAnalytics.mockImplementation(async (event: any) => {
    if (event.productId === "p1") throw new Error("WriteConflict: the write was aborted");
    p2Attempts += 1;
    if (p2Attempts <= 3) throw new Error("WriteConflict: the write was aborted");
  });
  await queueKafkaMessage(view("7", "p1", 0));
  await queueKafkaMessage(view("8", "p2", 1));

  await drain();

  expect(driftLines()).toHaveLength(1);
  expect(driftLines()[0]).toContain("1 of 2");
  expect(p2Attempts).toBe(4);
});

it("says nothing when the batch was recorded, even after a retry", async () => {
  let attempts = 0;
  mockUpdateUserAnalytics.mockImplementation(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("WriteConflict: the write was aborted");
  });
  await queueKafkaMessage(view("7", "p1"));

  await drain(2);

  // The retry landed, so nothing drifted: a count here would report a loss that
  // did not happen.
  expect(driftLines()).toHaveLength(0);
  expect(mockConsumer.commitOffsets).toHaveBeenCalledWith([
    { topic: TOPIC, partition: 0, offset: "8" },
  ]);
});

it("does not count an event that is only being retried", async () => {
  // One event is given up on and parked in this pass while another, which arrived
  // during the retries, fails its first attempt in the same pass. The second is still
  // in the queue and may well land, so counting it would report a loss that has not
  // happened: the count is 1 of 2, not 2 of 2.
  let attempts = 0;
  mockUpdateUserAnalytics.mockImplementation(async (event: any) => {
    if (event.productId === "p1") throw new Error("WriteConflict: the write was aborted");
    attempts += 1;
    throw new Error("WriteConflict: the write was aborted");
  });
  await queueKafkaMessage(view("7", "p1", 0));

  // Three passes bring p1 to the edge of the bound, then a second event arrives.
  await drain(PASSES_TO_BOUND - 1);
  await queueKafkaMessage(view("8", "p2", 1));
  await drain(1);

  expect(driftLines()).toHaveLength(1);
  expect(driftLines()[0]).toContain("1 of 2");
  expect(attempts).toBe(1);

  // The queue is module state shared by every case in this file, and this is the one
  // case that deliberately leaves an event on it. Let it land so the next case starts
  // from an empty queue rather than inheriting a retry.
  mockUpdateUserAnalytics.mockImplementation(async () => {});
  await drain(1);
});

it("says nothing when the commit itself failed, because nothing is lost yet", async () => {
  // The count is written after the commit because the commit is what makes the loss
  // permanent. If the commit throws, the offsets did not move, the records are
  // redelivered and the event is retried - so a count here would report a loss that
  // has not happened.
  mockUpdateUserAnalytics.mockImplementation(async () => {
    throw new Error("WriteConflict: the write was aborted");
  });
  mockConsumer.commitOffsets.mockRejectedValueOnce(new Error("commit failed"));
  await queueKafkaMessage(view("7", "p1"));

  await drain();

  expect(driftLines()).toHaveLength(0);
  const said = (console.error as jest.Mock).mock.calls.map((call) => String(call[0]));
  expect(said.filter((line) => line.includes("Error committing users-events offsets"))).toHaveLength(1);
});

// The storefront beacon accepts an action; the kafka consumer decides what to record
// for it. The two lists drifted apart: the storefront posts update_cart_quantity on
// every quantity change (apps/user-ui/src/store/index.tsx:542), the beacon accepts
// it, and the consumer's validActions has no branch for it - so the event is
// accepted at the door, produced to the topic, and then dropped by a bare `return`
// with nothing written anywhere. Nothing in either file could tell a deliberate
// no-op from a gap.
//
// The property: every action the beacon accepts is either recorded by the consumer
// or named as deliberately ignored, and a new beacon action that lands in neither
// fails here instead of disappearing in production.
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

jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

jest.mock("@packages/libs/lifecycle", () => ({
  __esModule: true,
  installGracefulShutdown: jest.fn(),
  scheduleJob: jest.fn(),
}));

const mockUpdateUserAnalytics = jest.fn(async () => {});
const mockUpdateShopAnalytics = jest.fn(async () => {});

jest.mock("../../apps/kafka-service/src/services/analytics.service", () => ({
  __esModule: true,
  countsAsShopTraffic: jest.requireActual(
    "../../apps/kafka-service/src/services/analytics.service",
  ).countsAsShopTraffic,
  updateUserAnalytics: (...args: any[]) => (mockUpdateUserAnalytics as any)(...args),
  updateShopAnalytics: (...args: any[]) => (mockUpdateShopAnalytics as any)(...args),
}));

let ALLOWED_ACTIONS: Set<string>;
let BEACON_ACTIONS: string[];
let IGNORED_ACTIONS: string[];
let validActions: string[];
let queueKafkaMessage: (args: any) => Promise<void>;
let processQueue: () => Promise<void>;

// The actions the consumer has a rule for, including the one its own branch handles.
const recorded = () => new Set([...validActions, "shop_visit"]);

// The actions the consumer accepts and deliberately records nothing for, with the
// reason written down in packages/utils/beacon-actions.ts.
const ignored = (): Set<string> => new Set<string>(IGNORED_ACTIONS);

beforeAll(() => {
  process.env.DATABASE_URL = "mongodb://example.invalid/test";
  process.env.INTERNAL_SERVICE_TOKEN = "test-token";
  // main.ts arms a timer for its tick, and a real one keeps the process alive after
  // the last case and re-enters the batch under the mocks.
  jest.useFakeTimers();
  ({ ALLOWED_ACTIONS } = require("../../apps/product-service/src/controllers/track"));
  ({ BEACON_ACTIONS, IGNORED_ACTIONS } = require("@packages/utils/beacon-actions"));
  const main = require("../../apps/kafka-service/src/main");
  validActions = main.validActions;
  queueKafkaMessage = main.queueKafkaMessage;
  processQueue = main.processQueue;
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  mockUpdateUserAnalytics.mockClear();
  mockUpdateShopAnalytics.mockClear();
  mockConsumer.commitOffsets.mockClear();
});

it("records or deliberately ignores every action the beacon accepts", () => {
  const unaccounted = [...ALLOWED_ACTIONS].filter(
    (action) => !recorded().has(action) && !ignored().has(action),
  );

  // The assertion that carries the fix: today this is the four login-prompt kinds and
  // update_cart_quantity, which the storefront really posts.
  expect(unaccounted).toEqual([]);
});

it("accepts exactly the shared vocabulary, so the two files cannot drift again", () => {
  // The beacon's set and the shared list are the same thing; a literal added to one
  // of them without the other fails here rather than in production.
  expect([...ALLOWED_ACTIONS].sort()).toEqual([...BEACON_ACTIONS].sort());
});

it("accepts every action the storefront actually posts", () => {
  // The other half of the pin. These are the literals in the client's own trackEvent
  // calls, which is the list that decides what must be accepted at the door:
  //   product_view            apps/user-ui/src/shared/modules/product/product-details.page.tsx:90
  //   shop_visit              apps/user-ui/src/shared/modules/seller/seller-profile.tsx:219
  //   add_to_cart             apps/user-ui/src/store/index.tsx:197
  //   remove_from_cart        apps/user-ui/src/store/index.tsx:287
  //   add_to_wishlist         apps/user-ui/src/store/index.tsx:357
  //   remove_from_wishlist    apps/user-ui/src/store/index.tsx:417
  //   update_cart_quantity    apps/user-ui/src/store/index.tsx:546
  // Dropping one from the vocabulary is not a tidy-up: the beacon answers 400 and the
  // client's fire-and-forget call swallows it, so the event stops existing.
  const posted = [
    "product_view",
    "shop_visit",
    "add_to_cart",
    "remove_from_cart",
    "add_to_wishlist",
    "remove_from_wishlist",
    "update_cart_quantity",
  ];

  expect(posted.filter((action) => !ALLOWED_ACTIONS.has(action))).toEqual([]);
});

it("records every action it says it records", async () => {
  for (const action of recorded()) {
    mockUpdateUserAnalytics.mockClear();
    mockUpdateShopAnalytics.mockClear();
    await queueKafkaMessage({
      topic: "users-events",
      partition: 0,
      message: {
        value: Buffer.from(
          JSON.stringify({ action, userId: "u1", productId: "p1", shopId: "s1" }),
        ),
        offset: "1",
      },
    });
    await processQueue();

    const wrote = mockUpdateUserAnalytics.mock.calls.length + mockUpdateShopAnalytics.mock.calls.length;
    expect({ action, wrote: wrote > 0 }).toEqual({ action, wrote: true });
  }
});

it("says so when an action is in neither list", async () => {
  const lines: string[] = [];
  const spy = jest.spyOn(console, "warn").mockImplementation((...args: any[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  });

  await queueKafkaMessage({
    topic: "users-events",
    partition: 0,
    message: { value: Buffer.from(JSON.stringify({ action: "cart_abandoned", userId: "u1" })), offset: "1" },
  });
  await processQueue();

  const said = lines.filter((line) => line.includes("cart_abandoned"));
  expect(said).toHaveLength(1);

  spy.mockRestore();
});

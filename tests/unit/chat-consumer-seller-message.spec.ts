// A seller's message is the one thing in a chat that can name a buyer's waiting
// case, and the case page had no fact for it: a buyer read "we have asked the
// seller for an answer" while the seller was in the conversation asking them a
// question. What this pins is the stamp - which case it lands on, that it lands
// once, and everything it must not touch.
//
// The stamp is driven through the consumer rather than called directly, because
// the wiring is half the change: a rule nothing calls is the failure this
// codebase keeps recording. The consumer stamps only the row it wrote itself;
// the socket stamps the row it wrote (apps/chatting-service/src/websocket.ts),
// so each stored message is stamped once by whoever stored it.

const stored: string[] = [];
const incrementUnseenCount = jest.fn(async () => undefined);

jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: (...args: any[]) => incrementUnseenCount(...(args as [])),
  unseenMessageKey: (senderType: string, senderId: string, createdAt: string) =>
    `${senderType}:${senderId}:${createdAt}`,
}));

// The conversation is a pair: the buyer and the seller's own user id, which is
// what findOrCreatePairConversation writes (participantIds: [userId, sellerId]).
let conversation: any = { participantIds: ["buyer-1", "seller-1"], isGroup: false };
let shop: any = { id: "shop-1" };
let cases: any[] = [];

const isUnset = (row: any, field: string) => row[field] === undefined || row[field] === null;

// unset() emits { OR: [{ field: null }, { field: { isSet: false } }] }, and the
// two arms are not the same test on Mongo: a plain null does not match an absent
// field. The fake keeps them apart so a where written by hand with a bare null
// would fail here too.
const matchesUnsetClauses = (row: any, where: any): boolean =>
  (where?.AND ?? []).every((clause: any) => {
    if (!clause?.OR) return true;
    return (clause.OR as any[]).some((arm) => {
      const [field, cond] = Object.entries(arm)[0] as [string, any];
      if (cond === null) return row[field] === null;
      if (cond?.isSet === false) return row[field] === undefined;
      return false;
    });
  });

const findUniqueConversation = jest.fn(async () => conversation);
const findUniqueShop = jest.fn(async () => shop);
const findManyCases = jest.fn(async ({ where, take }: any) =>
  cases
    .filter(
      (row) =>
        (where.userId === undefined || row.userId === where.userId) &&
        (where.shopId === undefined || row.shopId === where.shopId) &&
        (where.status === undefined || row.status === where.status) &&
        matchesUnsetClauses(row, where),
    )
    .slice(0, take ?? 50),
);
const updateManyCases = jest.fn(async ({ where, data }: any) => {
  const hit = cases.filter(
    (row) => (where.id === undefined || row.id === where.id) && matchesUnsetClauses(row, where),
  );
  hit.forEach((row) => Object.assign(row, data));
  return { count: hit.length };
});

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: {
      create: jest.fn(async (args: any) => {
        stored.push(args.data.content);
        return { id: `m-${stored.length}`, ...args.data };
      }),
    },
    conversationGroup: { findUnique: (...args: any[]) => findUniqueConversation(...(args as [])) },
    shops: { findUnique: (...args: any[]) => findUniqueShop(...(args as [])) },
    order_cases: {
      findMany: (...args: any[]) => findManyCases(...(args as [any])),
      updateMany: (...args: any[]) => updateManyCases(...(args as [any])),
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

const sellerMessage = (createdAt = "2026-12-10T09:00:00.000Z", content = "which size did it arrive in?") => ({
  conversationId: "c1",
  senderId: "seller-1",
  senderType: "seller",
  content,
  createdAt,
  clientMessageId: `client-${createdAt}`,
});

const buyerMessage = (createdAt = "2026-12-10T09:05:00.000Z") => ({
  conversationId: "c1",
  senderId: "buyer-1",
  senderType: "user",
  content: "it is the large one",
  createdAt,
  clientMessageId: `client-${createdAt}`,
});

const batchFor = (msg: any, offset = "7") => ({
  batch: { messages: [{ value: Buffer.from(JSON.stringify(msg)), offset }] },
  resolveOffset: jest.fn(),
  heartbeat: jest.fn(async () => undefined),
  commitOffsetsIfNecessary: jest.fn(async () => undefined),
});

beforeAll(async () => {
  await startConsumer();
});

beforeEach(() => {
  stored.length = 0;
  conversation = { participantIds: ["buyer-1", "seller-1"], isGroup: false };
  shop = { id: "shop-1" };
  cases = [];
  findUniqueConversation.mockClear();
  findUniqueShop.mockClear();
  findManyCases.mockClear();
  updateManyCases.mockClear();
  incrementUnseenCount.mockClear();
});

const waitingCase = (id: string, overrides: any = {}) => ({
  id,
  userId: "buyer-1",
  shopId: "shop-1",
  status: "awaiting_seller",
  ...overrides,
});

it("stamps the buyer's one waiting case when the seller writes", async () => {
  cases = [waitingCase("case-1")];
  const payload = batchFor(sellerMessage());

  await runBatch!(payload);

  // The buyer is the conversation's other participant, and the shop is the
  // seller's own - both read from the message, not from the case.
  expect(findUniqueConversation).toHaveBeenCalledWith({
    where: { id: "c1" },
    select: { participantIds: true, isGroup: true },
  });
  expect(findUniqueShop).toHaveBeenCalledWith({ where: { sellerId: "seller-1" }, select: { id: true } });
  expect(findManyCases.mock.calls[0][0].where).toMatchObject({
    userId: "buyer-1",
    shopId: "shop-1",
    status: "awaiting_seller",
  });
  expect(updateManyCases).toHaveBeenCalledTimes(1);
  expect(updateManyCases.mock.calls[0][0].where.id).toBe("case-1");
  expect(cases[0].sellerMessagedAt).toEqual(new Date("2026-12-10T09:00:00.000Z"));
});

it("does not stamp again on the seller's second message", async () => {
  cases = [waitingCase("case-1")];

  await runBatch!(batchFor(sellerMessage("2026-12-10T09:00:00.000Z", "hello?"), "1"));
  const first = cases[0].sellerMessagedAt;
  await runBatch!(batchFor(sellerMessage("2026-12-10T09:01:00.000Z", "still there?"), "2"));

  // One write, and the second message leaves the first stamp's time alone: the
  // fact is "the seller has written", not "when they last wrote".
  expect(updateManyCases).toHaveBeenCalledTimes(1);
  expect(cases[0].sellerMessagedAt).toEqual(first);
});

it("stamps nothing for a buyer's message", async () => {
  cases = [waitingCase("case-1")];
  const payload = batchFor(buyerMessage());

  await runBatch!(payload);

  expect(stored).toContain("it is the large one");
  expect(findUniqueConversation).not.toHaveBeenCalled();
  expect(updateManyCases).not.toHaveBeenCalled();
  expect(payload.resolveOffset).toHaveBeenCalledWith("7");
});

it("stamps neither case when the buyer has two waiting at the same shop", async () => {
  // A conversation is per pair, not per order, so the message names neither.
  // Guessing would tell one of them the seller wrote about their order.
  cases = [waitingCase("case-1"), waitingCase("case-2")];

  await runBatch!(batchFor(sellerMessage()));

  // It looked - the read is what makes "more than one" a fact rather than a
  // guess - and then declined to write.
  expect(findManyCases).toHaveBeenCalledTimes(1);
  expect(updateManyCases).not.toHaveBeenCalled();
  expect(cases.every((row) => row.sellerMessagedAt === undefined)).toBe(true);
});

it("moves nothing: the only field written is the message stamp", async () => {
  cases = [waitingCase("case-1", { escalatedAt: new Date("2026-12-09T00:00:00.000Z") })];

  await runBatch!(batchFor(sellerMessage()));

  const write = updateManyCases.mock.calls[0][0];
  // A message is not an answer. Setting sellerAnsweredAt would hand the case to
  // the sweep's second pass as though the round were over, and a status write
  // would take the seller's own decision away from them.
  expect(Object.keys(write.data)).toEqual(["sellerMessagedAt"]);
  expect(write.data.status).toBeUndefined();
  expect(write.data.sellerAnsweredAt).toBeUndefined();
  expect(write.data.escalatedAt).toBeUndefined();
  expect(write.where.status).toBeUndefined();
  expect(cases[0].status).toBe("awaiting_seller");
  expect(cases[0].sellerAnsweredAt).toBeUndefined();
  // The escalation that already happened stays, and the clock is untouched: a
  // seller who wrote and did not decide is still escalated when it runs out.
  expect(cases[0].escalatedAt).toEqual(new Date("2026-12-09T00:00:00.000Z"));
});

it("keeps the message when the stamp itself fails", async () => {
  cases = [waitingCase("case-1")];
  findManyCases.mockRejectedValueOnce(new Error("mongo is down"));
  const payload = batchFor(sellerMessage());

  // A case that could not be named is not a lost message, and it is not a
  // stalled partition either: the row is stored and the offset resolves.
  await expect(runBatch!(payload)).resolves.toBeUndefined();

  expect(stored).toContain("which size did it arrive in?");
  expect(payload.resolveOffset).toHaveBeenCalledWith("7");
});

it("stamps nothing when the conversation is not the pair, or the shop is gone", async () => {
  cases = [waitingCase("case-1")];

  conversation = { participantIds: ["buyer-1", "seller-1", "someone-else"], isGroup: false };
  await runBatch!(batchFor(sellerMessage()));
  expect(updateManyCases).not.toHaveBeenCalled();

  conversation = { participantIds: ["buyer-1", "someone-else"], isGroup: false };
  await runBatch!(batchFor(sellerMessage()));
  expect(updateManyCases).not.toHaveBeenCalled();

  conversation = { participantIds: ["buyer-1", "seller-1"], isGroup: false };
  shop = null;
  await runBatch!(batchFor(sellerMessage()));
  expect(updateManyCases).not.toHaveBeenCalled();
});

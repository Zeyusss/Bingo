/**
 * Row 119 against a real MongoDB: a message row whose stored `content` is not
 * text, read through the four endpoints that used to lose every conversation
 * because of it.
 *
 * This file is the one place the query itself is exercised. The unit specs fake
 * the collection, and a fake agrees with whatever pipeline it is handed; here the
 * row is written the way a raw write leaves it - an object where the schema says
 * String? - and the reads are the ones the service actually runs.
 *
 * It also pins the two answers the fix's commit body relies on, so a Prisma
 * upgrade that changes them fails here instead of in someone's inbox:
 *
 *   - a result extension's compute never runs on the poisoned row, because the
 *     client throws while deserializing the result it would have been given;
 *   - a query extension does run, and still cannot see or repair the row - it
 *     wraps the query, not the deserializer.
 *
 * Needs a replica set, because Prisma's Mongo connector needs one to write:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";

// Deliberately not falling back to DATABASE_URL: this file empties the
// collections it uses.
const url = process.env.MONGO_TEST_URL ?? "";

jest.mock("@packages/libs/redis/message.redis", () => ({
  __esModule: true,
  clearSeenMessages: jest.fn(),
  getUnseenCount: jest.fn(async () => 0),
  unseenMessageKey: jest.fn(),
}));

jest.mock("../../apps/chatting-service/src/presence-lease", () => ({
  __esModule: true,
  isIdentityOnline: jest.fn(async () => true),
}));

jest.mock("../../apps/chatting-service/src/live-events", () => ({
  __esModule: true,
  pushToParticipants: jest.fn(),
}));

let prisma: PrismaClient;
let readMessages: (args: any) => Promise<{ rows: any[]; coerced: Set<string> }>;
let getUserConversations: any;
let getSellerConversations: any;
let fetchMessages: any;
let fetchSellerMessages: any;

const buyerId = "64b7f0f0f0f0f0f0f0f0c101";
const sellerId = "64b7f0f0f0f0f0f0f0f0c102";
const shopId = "64b7f0f0f0f0f0f0f0f0c103";
const conversationId = "64b7f0f0f0f0f0f0f0f0c104";
const poisonedId = "64b7f0f0f0f0f0f0f0f0c105";
const before = "64b7f0f0f0f0f0f0f0f0c106";
const after = "64b7f0f0f0f0f0f0f0f0c107";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 9, minute, 0));

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (handler: any, req: any) => {
  const res = makeRes();
  const next = jest.fn();
  await handler(req, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0];
};

const buyerInbox = () =>
  call(getUserConversations, { role: "user", user: { id: buyerId } });

const sellerInbox = () =>
  call(getSellerConversations, { role: "seller", seller: { id: sellerId } });

const buyerThread = () =>
  call(fetchMessages, { role: "user", user: { id: buyerId }, params: { conversationId }, query: {} });

const sellerThread = () =>
  call(fetchSellerMessages, { role: "seller", seller: { id: sellerId }, params: { conversationId }, query: {} });

// The poison: the only way a non-string body can get in, since the socket's shape
// check and the Kafka consumer both refuse one.
const poison = (messageId: string, value: unknown) =>
  prisma.$runCommandRaw({
    update: "message",
    updates: [{ q: { _id: { $oid: messageId } }, u: { $set: { content: value } } }],
  });

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "Prisma's Mongo connector writes only against a replica set.",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ readMessages } = require("../../apps/chatting-service/src/message-read"));
  ({
    getUserConversations,
    getSellerConversations,
    fetchMessages,
    fetchSellerMessages,
  } = require("../../apps/chatting-service/src/controllers/chatting"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  for (const collection of ["message", "participant", "conversationGroup", "shops", "sellers", "users"]) {
    await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
  }

  await prisma.users.create({
    data: { id: buyerId, name: "Buyer", email: "buyer@example.test", password: "x" },
  });
  await prisma.sellers.create({
    data: {
      id: sellerId,
      name: "Seller",
      email: "seller@example.test",
      phone_number: "+201000000099",
      country: "EG",
      password: "x",
    },
  });
  await prisma.shops.create({
    data: { id: shopId, name: "Shop", slug: "shop", address: "Cairo", sellerId, category: [] },
  });
  await prisma.conversationGroup.create({
    data: { id: conversationId, creatorId: buyerId, participantIds: [buyerId, sellerId] },
  });
  await prisma.participant.create({ data: { conversationId, userId: buyerId } });
  await prisma.participant.create({ data: { conversationId, sellerId } });

  const message = (id: string, sender: string, senderType: string, content: string, minute: number) => ({
    id,
    conversationId,
    senderId: sender,
    senderType,
    content,
    createdAt: at(minute),
  });
  await prisma.message.create({ data: message(before, buyerId, "user", "is it in stock?", 0) });
  await prisma.message.create({ data: message(poisonedId, sellerId, "seller", "yes, three left", 1) });
  await prisma.message.create({ data: message(after, buyerId, "user", "I'll take two", 2) });

  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("why the read had to change", () => {
  it("the plain typed read throws on the poisoned row, before any mapper could run", async () => {
    await poison(poisonedId, { a: 1 });

    await expect(prisma.message.findMany({ where: { conversationId } })).rejects.toMatchObject({
      code: "P2023",
    });
  });

  it("a result extension never sees the row: the compute does not run", async () => {
    await poison(poisonedId, { a: 1 });
    const compute = jest.fn((message: any) =>
      typeof message.content === "string" ? message.content : null,
    );
    const extended = prisma.$extends({
      result: { message: { content: { needs: { content: true }, compute } } },
    });

    await expect(extended.message.findMany({ where: { conversationId } })).rejects.toMatchObject({
      code: "P2023",
    });
    expect(compute).not.toHaveBeenCalled();
  });

  it("a query extension runs, and still cannot see or repair the row", async () => {
    await poison(poisonedId, { a: 1 });
    const ran = jest.fn();
    const extended = prisma.$extends({
      query: {
        message: {
          async findMany({ args, query }: any) {
            ran();
            return query(args);
          },
        },
      },
    });

    await expect(extended.message.findMany({ where: { conversationId } })).rejects.toMatchObject({
      code: "P2023",
    });
    expect(ran).toHaveBeenCalled();
  });
});

describe("the read that replaces it", () => {
  it("returns every row, in order, with the body that is not text as null", async () => {
    await poison(poisonedId, { a: 1 });

    const read = await readMessages({
      where: { conversationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });

    expect(read.rows.map((row: any) => row.id)).toEqual([after, poisonedId, before]);
    expect(read.rows.map((row: any) => row.content)).toEqual(["I'll take two", null, "is it in stock?"]);
    expect([...read.coerced]).toEqual([poisonedId]);
  });

  it("logs the message id it coerced", async () => {
    await poison(poisonedId, 42);

    await readMessages({ where: { conversationId } });

    const lines = (console.error as jest.Mock).mock.calls.map((entry) => String(entry[0]));
    expect(lines.some((line) => line.includes(poisonedId))).toBe(true);
  });

  it("keeps the distinct-per-conversation read the inbox uses", async () => {
    await poison(poisonedId, { a: 1 });

    const read = await readMessages({
      where: { conversationId: { in: [conversationId] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      distinct: ["conversationId"],
    });

    expect(read.rows).toHaveLength(1);
    expect(read.rows[0].id).toBe(after);
  });
});

describe("the buyer's inbox and thread", () => {
  it("returns the conversation and says the newest line cannot be shown", async () => {
    // The row the inbox would quote is the one that cannot be read, which is the
    // shape the live click-through found: the thread exists, the list is empty.
    await poison(after, { a: 1 });

    const inbox = await buyerInbox();

    expect(inbox.conversations).toHaveLength(1);
    expect(inbox.conversations[0].conversationId).toBe(conversationId);
    expect(inbox.conversations[0].lastMessage).toBe("This message can't be shown");
  });

  it("returns the thread with the poisoned row and the messages around it", async () => {
    await poison(poisonedId, { a: 1 });

    const thread = await buyerThread();

    expect(thread.messages.map((message: any) => message.id)).toEqual([after, poisonedId, before]);
    expect(thread.messages.map((message: any) => message.content)).toEqual([
      "I'll take two",
      null,
      "is it in stock?",
    ]);
  });
});

describe("the seller's inbox and thread", () => {
  it("returns the conversation and says the newest line cannot be shown", async () => {
    await poison(after, { a: 1 });

    const inbox = await sellerInbox();

    expect(inbox.conversations).toHaveLength(1);
    expect(inbox.conversations[0].lastMessage).toBe("This message can't be shown");
  });

  it("returns the thread with the poisoned row and the messages around it", async () => {
    await poison(poisonedId, { a: 1 });

    const thread = await sellerThread();

    expect(thread.messages.map((message: any) => message.id)).toEqual([after, poisonedId, before]);
    expect(thread.messages.map((message: any) => message.content)).toEqual([
      "I'll take two",
      null,
      "is it in stock?",
    ]);
  });
});

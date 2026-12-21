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
 * The schema is this file's, not the database's. It runs against its own scratch
 * database (the one in MONGO_TEST_URL with `_row119` appended), drops the message
 * collection before each case, and installs the deploy step's validator itself
 * where a case is about the deploy step. That is what makes the suite green on a
 * database where `scripts/create-message-content-validator.mjs` has run and on
 * one where it has not: the earlier version needed a database where a non-string
 * body could still be written, so the suite and the deploy step could not both
 * be true. Neither deploy script is run from here.
 *
 * Needs a replica set, because Prisma's Mongo connector needs one to write:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

// Deliberately not falling back to DATABASE_URL: this file empties the
// collections it uses.
const url = process.env.MONGO_TEST_URL ?? "";

// The same rule scripts/create-message-content-validator.mjs installs, written
// here so the cases can put it on and take it off. tests/unit/message-read.spec.ts
// and the validator script itself are the other halves of that agreement; a rule
// that drifted from the script would leave these cases testing a validator the
// deploy never installs.
const VALIDATOR = {
  $jsonSchema: {
    bsonType: "object",
    properties: {
      content: { bsonType: ["string", "null"] },
    },
  },
};
const VALIDATOR_OPTIONS = { validator: VALIDATOR, validationLevel: "strict", validationAction: "error" };

const scratchDatabaseUrl = (base: string): string => {
  const parsed = new URL(base);
  const name = parsed.pathname.replace(/^\//, "") || "bingo_test";
  parsed.pathname = `/${name}_row119`;
  return parsed.toString();
};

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
let readMessages: (args: any) => Promise<{ rows: any[]; coerced: Set<string>; unavailable: Set<string> }>;
let readMessage: (args: any) => Promise<any>;
let getUserConversations: any;
let getSellerConversations: any;
let fetchMessages: any;
let fetchSellerMessages: any;
let deleteMessage: any;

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

const setBody = (messageId: string, value: any) =>
  prisma.$runCommandRaw({
    update: "message",
    updates: [{ q: { _id: { $oid: messageId } }, u: { $set: { content: value } } }],
  });

// The poison: the only way a non-string body can get in, since the socket's shape
// check and the Kafka consumer both refuse one.
//
// The reply is asserted, not ignored. With the deploy step's validator on the
// collection Mongo refuses this write with ok:1, n:0 and a writeErrors entry
// carrying code 121, so no row is poisoned - and a helper that ignored the reply
// turned that into nine tests failing with "Received promise resolved instead of
// rejected", a red suite that said nothing about the cause. This throws with the
// server's own reply instead, and names the likely reason.
const poison = async (messageId: string, value: any) => {
  const reply = (await setBody(messageId, value)) as any;
  const writeErrors = Array.isArray(reply?.writeErrors) ? reply.writeErrors : [];
  if (reply?.ok !== 1 || writeErrors.length > 0 || Number(reply?.n) !== 1) {
    throw new Error(
      `the poison write to message ${messageId} was refused rather than applied: ${JSON.stringify(reply)}. ` +
        "These cases need the collection without a validator; the collection this file owns is dropped before each case, " +
        "so a refusal here means the validator came from somewhere else.",
    );
  }
};

// The deploy step's rule, on and off. Installing it is not the deploy script:
// that script refuses to run over rows the repair has not cleaned and proves
// itself with a probe write, and it is not this suite's to run.
const installValidator = async () => {
  const reply = (await prisma.$runCommandRaw({ collMod: "message", ...VALIDATOR_OPTIONS })) as any;
  if (reply?.ok !== 1) throw new Error(`could not install the validator: ${JSON.stringify(reply)}`);
};

const removeValidator = async () => {
  await prisma.$runCommandRaw({ collMod: "message", validator: {} });
};

beforeAll(async () => {
  assertTestDatabase(scratchDatabaseUrl(url), "tests/integration/message-content-read.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "Prisma's Mongo connector writes only against a replica set.",
    );
  }
  process.env.DATABASE_URL = scratchDatabaseUrl(url);
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ readMessages, readMessage } = require("@packages/libs/message-read"));
  ({
    getUserConversations,
    getSellerConversations,
    fetchMessages,
    fetchSellerMessages,
    deleteMessage,
  } = require("../../apps/chatting-service/src/controllers/chatting"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  for (const collection of ["participant", "conversationGroup", "shops", "sellers", "users"]) {
    await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
  }
  // Dropped rather than emptied: dropping the collection is what removes a
  // validator, and each case below decides for itself whether one is on.
  await prisma.$runCommandRaw({ drop: "message" });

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
    data: { id: shopId, name: "Shop", slug: "shop", address: "Cairo", sellerId, category: [], isDeleted: false },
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
    expect([...read.unavailable]).toEqual([]);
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

describe("taking a message back", () => {
  // The unit spec fakes the model, so it cannot see that a full-row findUnique
  // deserializes the body. This is the case that does: restore the full-row read
  // in deleteMessage and it throws P2023 here while all fifteen unit tests stay
  // green, which is exactly the gap the review named.
  it("takes back a message whose stored body is not text", async () => {
    await poison(poisonedId, { a: 1 });

    const res = makeRes();
    const next = jest.fn();
    await deleteMessage(
      { params: { messageId: poisonedId }, role: "seller", seller: { id: sellerId } },
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);

    const row = await prisma.message.findUnique({
      where: { id: poisonedId },
      select: { deletedAt: true, deletedBy: true },
    });
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(row?.deletedBy).toBe(sellerId);
  });
});

// Last, because the validator stays on the collection for the rest of this
// describe's cases. The order is the deploy's own: rows that are already there
// (one of them poisoned) first, then the rule that refuses new ones.
describe("after the deploy step has run", () => {
  beforeEach(async () => {
    await poison(poisonedId, { a: 1 });
    await installValidator();
  });

  afterAll(async () => {
    await removeValidator();
  });

  it("refuses a write that would store a body which is not text", async () => {
    const reply = (await setBody(before, { a: 1 })) as any;

    expect(reply.ok).toBe(1);
    expect(reply.n).toBe(0);
    expect(reply.writeErrors?.[0]?.code).toBe(121);
  });

  it("the poison helper says the write was refused instead of pretending a row was poisoned", async () => {
    // This is the failure that made the suite red on a deployed database: the
    // helper ignored the reply, so the row was never poisoned and the reads
    // resolved where the case expected a throw. It throws now, and it names the
    // reason.
    await expect(poison(before, { a: 1 })).rejects.toThrow(/was refused rather than applied/);
  });

  it("refuses an insert whose body is not text", async () => {
    const reply = (await prisma.$runCommandRaw({
      insert: "message",
      documents: [{ _id: { $oid: "64b7f0f0f0f0f0f0f0f0c108" }, conversationId, content: { a: 1 } }],
    })) as any;

    expect(reply.ok).toBe(1);
    expect(reply.writeErrors?.[0]?.code).toBe(121);
  });

  it("still answers the buyer's thread, with the row that predates the validator as null", async () => {
    const thread = await buyerThread();

    expect(thread.messages.map((message: any) => message.id)).toEqual([after, poisonedId, before]);
    expect(thread.messages.map((message: any) => message.content)).toEqual([
      "I'll take two",
      null,
      "is it in stock?",
    ]);
  });

  it("still answers the seller's inbox with the conversation", async () => {
    const inbox = await sellerInbox();

    expect(inbox.conversations).toHaveLength(1);
    expect(inbox.conversations[0].conversationId).toBe(conversationId);
  });
});

// #1020: the door's unique read, against a real mongod.
//
// `readMessage` handed a compound-unique input to `prisma.message.findMany`,
// which takes field filters only, so every call threw PrismaClientValidationError
// ("Unknown argument conversationId_clientMessageId"). No unit double could have
// caught it: the double is what agreed with the call. This case runs the real
// query on the real engine, which is where the wrong shape was wrong.
describe("the unique read, on the real engine", () => {
  it("answers a compound-unique read instead of throwing on it", async () => {
    await prisma.message.create({
      data: {
        id: "64b7f0f0f0f0f0f0f0f0c108",
        conversationId,
        clientMessageId: "dedupe-key-1",
        senderId: buyerId,
        senderType: "user",
        content: "is the blue one in stock?",
        createdAt: at(3),
      },
    });

    const found = await readMessage({
      where: { conversationId_clientMessageId: { conversationId, clientMessageId: "dedupe-key-1" } },
    });

    expect(found).toMatchObject({
      id: "64b7f0f0f0f0f0f0f0f0c108",
      conversationId,
      clientMessageId: "dedupe-key-1",
      content: "is the blue one in stock?",
    });
  });

  it("returns nothing, rather than throwing, when the key names no row", async () => {
    const found = await readMessage({
      where: { conversationId_clientMessageId: { conversationId, clientMessageId: "never-written" } },
    });

    expect(found).toBeUndefined();
  });

  it("refuses a partial compound key instead of returning the first message", async () => {
    // The reviewer's measurement: this input answered with the first message in
    // the conversation, because the missing half simply dropped out of the
    // filter. Messages are seeded, so "the first one" is a real row that a
    // degraded filter would have returned.
    const partial: any = { conversationId_clientMessageId: { conversationId } };

    await expect(readMessage({ where: partial })).rejects.toMatchObject({
      name: "MessageReadValidationError",
    });
  });

  it("still reads the body from the raw document, not from the typed selection", async () => {
    // The single-door invariant, on the unique path: the row is poisoned and the
    // unique read still answers, with the body reported as unshowable rather
    // than taking the read down.
    await poison(poisonedId, { a: 1 });

    const poisonedRow = await prisma.message.findFirst({ where: { id: poisonedId }, select: { clientMessageId: true } });
    const found = await readMessage({
      where: {
        conversationId_clientMessageId: {
          conversationId,
          clientMessageId: String(poisonedRow?.clientMessageId),
        },
      },
    });

    expect(found).toMatchObject({ id: poisonedId, content: null });
  });
});

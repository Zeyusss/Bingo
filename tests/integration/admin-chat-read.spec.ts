/**
 * Row 119 in admin-service: the same collection, the same defect, the other
 * service.
 *
 * apps/admin-service read message rows with a full-row findFirst for the last
 * message of each conversation and a full-row findMany for the thread. Both
 * deserialize `content`, so one stored body that is not text made both handlers
 * throw P2023 into the shared error middleware: the admin's chat list and thread
 * view answered nothing for the whole page. Measured on the base tree against a
 * real mongod, `next` receives the P2023 and no response is written; on this tree
 * both answer 200 and the poisoned row is in the answer with `content: null`.
 *
 * Its own scratch database (`_row119_admin`), because jest runs spec files in
 * parallel workers and this one empties what it uses.
 *
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
import { PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

const scratchDatabaseUrl = (base: string): string => {
  const parsed = new URL(base);
  const name = parsed.pathname.replace(/^\//, "") || "bingo_test";
  parsed.pathname = `/${name}_row119_admin`;
  return parsed.toString();
};

jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  __esModule: true,
  auditAdminAction: jest.fn(),
}));

let prisma: PrismaClient;
let getAdminChats: any;
let getAdminChatMessages: any;

const buyerId = "64b7f0f0f0f0f0f0f0f0d101";
const sellerId = "64b7f0f0f0f0f0f0f0f0d102";
const shopId = "64b7f0f0f0f0f0f0f0f0d103";
const conversationId = "64b7f0f0f0f0f0f0f0f0d104";
const poisonedId = "64b7f0f0f0f0f0f0f0f0d105";
const olderId = "64b7f0f0f0f0f0f0f0f0d106";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 10, minute, 0));

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const poison = async (messageId: string, value: any) => {
  const reply = (await prisma.$runCommandRaw({
    update: "message",
    updates: [{ q: { _id: { $oid: messageId } }, u: { $set: { content: value } } }],
  })) as any;
  const writeErrors = Array.isArray(reply?.writeErrors) ? reply.writeErrors : [];
  if (reply?.ok !== 1 || writeErrors.length > 0 || Number(reply?.n) !== 1) {
    throw new Error(`the poison write to message ${messageId} was refused rather than applied: ${JSON.stringify(reply)}`);
  }
};

beforeAll(async () => {
  assertTestDatabase(scratchDatabaseUrl(url), "tests/integration/admin-chat-read.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "Prisma's Mongo connector writes only against a replica set.",
    );
  }
  process.env.DATABASE_URL = scratchDatabaseUrl(url);
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ getAdminChats, getAdminChatMessages } = require("../../apps/admin-service/src/controllers/admin/chats"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  for (const collection of ["participant", "conversationGroup", "shops", "sellers", "users"]) {
    await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
  }
  await prisma.$runCommandRaw({ drop: "message" });

  await prisma.users.create({
    data: { id: buyerId, name: "Buyer", email: "buyer@example.test", password: "x" },
  });
  await prisma.sellers.create({
    data: {
      id: sellerId,
      name: "Seller",
      email: "seller@example.test",
      phone_number: "+201000000098",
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

  await prisma.message.create({
    data: { id: olderId, conversationId, senderId: buyerId, senderType: "user", content: "is it in stock?", createdAt: at(0) },
  });
  await prisma.message.create({
    data: { id: poisonedId, conversationId, senderId: sellerId, senderType: "seller", content: "yes, three left", createdAt: at(1) },
  });

  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("the admin's chat list", () => {
  it("answers with the conversation whose newest body is not text", async () => {
    await poison(poisonedId, { a: 1 });

    const res = makeRes();
    const next = jest.fn();
    await getAdminChats({ query: {} } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.chats).toHaveLength(1);
    expect(body.chats[0]).toMatchObject({
      conversationId,
      customer: { id: buyerId, name: "Buyer" },
      seller: { id: sellerId, shopName: "Shop" },
      messageCount: 2,
      lastMessage: { content: null, deleted: false, senderType: "seller" },
    });
  });
});

describe("the admin's thread view", () => {
  it("answers with the thread, the poisoned row present and null", async () => {
    await poison(poisonedId, { a: 1 });

    const res = makeRes();
    const next = jest.fn();
    await getAdminChatMessages({ params: { conversationId }, query: {} } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.messages.map((message: any) => message.id)).toEqual([olderId, poisonedId]);
    expect(body.messages.map((message: any) => message.content)).toEqual(["is it in stock?", null]);
    expect(body.pagination).toMatchObject({ total: 2, page: 1 });
  });
});

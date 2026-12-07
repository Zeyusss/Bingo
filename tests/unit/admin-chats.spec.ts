jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
    sellers: { findMany: jest.fn() },
    conversationGroup: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() },
    participant: { findMany: jest.fn() },
    message: { findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn() },
  },
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import { getAdminChats, getAdminChatMessages } from "../../apps/admin-service/src/controllers/admin/chats";
import { storedContentAnswer } from "../support/message-content-fake";

const db = prisma as any;
const cid = "64b7f0f0f0f0f0f0f0f0f0a1";
const uid = "64b7f0f0f0f0f0f0f0f0f0b1";
const sid = "64b7f0f0f0f0f0f0f0f0f0c1";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// The newest message of the conversation, through the two steps the one door
// sends: the typed read without `content`, then the raw document that carries
// it. A fake that answers only the first step is not covering the read.
const newestMessage = (row: { id: string } & Record<string, unknown>) => {
  db.message.findMany.mockResolvedValue([row]);
  db.message.aggregateRaw.mockImplementation(storedContentAnswer([row]));
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
  db.conversationGroup.findMany.mockResolvedValue([{ id: cid, updatedAt: new Date("2026-12-01") }]);
  db.conversationGroup.count.mockResolvedValue(1);
  db.participant.findMany.mockResolvedValue([
    { conversationId: cid, userId: uid },
    { conversationId: cid, sellerId: sid },
  ]);
  db.message.findMany.mockResolvedValue([]);
  db.message.aggregateRaw.mockImplementation(storedContentAnswer([]));
  db.message.count.mockResolvedValue(3);
  db.users.findMany.mockResolvedValue([{ id: uid, name: "Sara", email: "s@x.com" }]);
  db.sellers.findMany.mockResolvedValue([{ id: sid, name: "Omar", shop: { id: "s1", name: "Shop" } }]);
  db.shops.findMany.mockResolvedValue([]);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("getAdminChats", () => {
  it("lists chats with customer, seller, count, and hides deleted last message text", async () => {
    newestMessage({ id: "m1", conversationId: cid, content: "secret", deletedAt: new Date(), senderType: "user", createdAt: new Date() });
    const res = makeRes();
    await getAdminChats({ query: {} } as any, res, jest.fn());
    const body = res.json.mock.calls[0][0];
    expect(body.chats[0]).toMatchObject({
      conversationId: cid,
      customer: { name: "Sara" },
      seller: { shopName: "Shop" },
      messageCount: 3,
      lastMessage: { content: null, deleted: true },
    });
    expect(body.pagination).toMatchObject({ total: 1, page: 1 });
  });

  it("search narrows to conversations of matching users or shops", async () => {
    const res = makeRes();
    await getAdminChats({ query: { q: "sara" } } as any, res, jest.fn());
    expect(db.users.findMany).toHaveBeenCalled();
    expect(db.conversationGroup.findMany.mock.calls[0][0].where).toEqual({ id: { in: [cid] } });
    // The last-message read follows the narrowed set and nothing else.
    expect(db.message.findMany.mock.calls.every((call: any[]) => call[0].where.conversationId === cid)).toBe(true);
  });
});

describe("getAdminChats search text", () => {
  it("escapes regex characters so ( and .* are plain text", async () => {
    await getAdminChats({ query: { q: "(a.*" } } as any, makeRes(), jest.fn());
    const where = db.users.findMany.mock.calls[0][0].where;
    expect(where.OR[0].name.contains).toBe("\\(a\\.\\*");
    expect(db.shops.findMany.mock.calls[0][0].where.name.contains).toBe("\\(a\\.\\*");
  });
  it("reads the last message through the one door, one read per conversation", async () => {
    await getAdminChats({ query: {} } as any, makeRes(), jest.fn());
    expect(db.message.findMany).toHaveBeenCalledTimes(1);
    expect(db.message.findMany.mock.calls[0][0]).toMatchObject({
      where: { conversationId: cid },
      orderBy: { createdAt: "desc" },
      take: 1,
      omit: { content: true },
    });
  });

  it("answers with the conversation when its newest body is not text", async () => {
    // Row 119 in admin-service: the full-row findFirst this replaced threw P2023
    // here and the whole list answered nothing.
    newestMessage({ id: "m1", conversationId: cid, content: { a: 1 }, deletedAt: null, senderType: "user", createdAt: new Date() });

    const res = makeRes();
    const next = jest.fn();
    await getAdminChats({ query: {} } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].chats[0]).toMatchObject({
      conversationId: cid,
      lastMessage: { content: null, deleted: false, senderType: "user" },
    });
  });
});

describe("getAdminChatMessages", () => {
  it("rejects a bad id without touching the database", async () => {
    const next = jest.fn();
    await getAdminChatMessages({ params: { conversationId: "nope" }, query: {} } as any, makeRes(), next);
    expect(next).toHaveBeenCalled();
    expect(db.conversationGroup.findUnique).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown conversation and writes no audit row", async () => {
    db.conversationGroup.findUnique.mockResolvedValue(null);
    const res = makeRes();
    await getAdminChatMessages({ params: { conversationId: cid }, query: {} } as any, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404);
    expect(auditAdminAction).not.toHaveBeenCalled();
  });

  it("marks deleted messages and records the view", async () => {
    db.conversationGroup.findUnique.mockResolvedValue({ id: cid });
    newestMessage({
      id: "m1",
      conversationId: cid,
      content: "secret",
      deletedAt: new Date(),
      senderType: "user",
      createdAt: new Date(),
    });
    const res = makeRes();
    await getAdminChatMessages({ params: { conversationId: cid }, query: {} } as any, res, jest.fn());
    expect(res.json.mock.calls[0][0].messages[0]).toMatchObject({ id: "m1", deleted: true });
    expect(auditAdminAction).toHaveBeenCalledWith(expect.anything(), "chat.view", { type: "chat", id: cid }, { page: 1 });
  });

  it("answers with the thread when one of its bodies is not text", async () => {
    db.conversationGroup.findUnique.mockResolvedValue({ id: cid });
    newestMessage({
      id: "m1",
      conversationId: cid,
      content: { a: 1 },
      deletedAt: null,
      senderType: "user",
      createdAt: new Date(),
    });

    const res = makeRes();
    const next = jest.fn();
    await getAdminChatMessages({ params: { conversationId: cid }, query: {} } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].messages).toEqual([
      expect.objectContaining({ id: "m1", content: null, deleted: false }),
    ]);
  });
});

// Row 119, the read half: a message row whose stored body is not text.
//
// Prisma deserializes `content` as String? and throws P2023 on anything else, so
// one such row made every conversation in the page fail - measured against a real
// mongod in tests/integration/message-content-read.spec.ts, which is where the
// query itself is exercised. This file pins the contract of the module the four
// reads go through, with a fake that answers the two steps it sends:
//
//   - the typed read must not ask for `content` at all (a select or omit that
//     leaves it in is the defect, whatever the mapping afterwards says),
//   - every row comes back, in order, with a non-text body as null and its id
//     logged,
//   - a body that is legitimately null is not reported as an integrity problem,
//   - the list preview says what the open thread says for that row instead of
//     telling the reader to start a conversation they are already in.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: { findMany: jest.fn(), aggregateRaw: jest.fn() },
    conversationGroup: { findMany: jest.fn(), findUnique: jest.fn() },
    participant: { findMany: jest.fn(), findFirst: jest.fn() },
    sellers: { findMany: jest.fn(), findUnique: jest.fn() },
    users: { findMany: jest.fn(), findUnique: jest.fn() },
  },
}));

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

jest.mock("@packages/error-handler", () => ({
  __esModule: true,
  AuthError: class AuthError extends Error {},
  ForbiddenError: class ForbiddenError extends Error {},
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import { UNSHOWABLE } from "@packages/utils/message-content";
import { conversationPreview, readMessages } from "@packages/libs/message-read";
import { getUserConversations, fetchMessages } from "../../apps/chatting-service/src/controllers/chatting";
import { storedContentAnswer } from "../support/message-content-fake";
import { guardSharedDouble } from "../helpers/shared-double-guard";

const db = prisma as any;

const conversationId = "64b7f0f0f0f0f0f0f0f0c001";
const buyerId = "64b7f0f0f0f0f0f0f0f0c002";
const sellerId = "64b7f0f0f0f0f0f0f0f0c003";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 7, 9, minute, 0));

// Three messages, newest first the way the reads order them. The middle one is
// the row this whole row is about: its stored body is an object, the shape a raw
// write leaves behind.
const poisoned = { id: "64b7f0f0f0f0f0f0f0f0c010", conversationId, content: { a: 1 }, createdAt: at(2), deletedAt: null };
const newest = { id: "64b7f0f0f0f0f0f0f0f0c011", conversationId, content: "still there", createdAt: at(1), deletedAt: null };
const oldest = { id: "64b7f0f0f0f0f0f0f0f0c012", conversationId, content: "also still there", createdAt: at(0), deletedAt: null };
const rows = [poisoned, newest, oldest];

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

let errorSpy: jest.SpyInstance;

// The mocked client is created once at module load and never re-created, so its members outlive a
// case. message.findMany and message.aggregateRaw are put back by the beforeEach below, and six more
// are reset there because the guard named them: the conversation and seller reads are armed by the
// later cases and nothing put them back. Those eight are not watched. The two user reads no case
// arms are watched, so a case that starts arming one is caught rather than inherited.
guardSharedDouble("message-read client", prisma as any, [
  "users.findMany",
  "users.findUnique",
]);

beforeEach(() => {
  jest.clearAllMocks();
  db.conversationGroup.findMany.mockReset();
  db.conversationGroup.findUnique.mockReset();
  db.participant.findMany.mockReset();
  db.participant.findFirst.mockReset();
  db.sellers.findMany.mockReset();
  db.sellers.findUnique.mockReset();
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  db.message.findMany.mockResolvedValue(rows);
  db.message.aggregateRaw.mockImplementation(storedContentAnswer(rows));
});

afterEach(() => {
  errorSpy.mockRestore();
});

const loggedLines = () => errorSpy.mock.calls.map((call) => String(call[0]));

describe("the typed read", () => {
  it("never asks Prisma for the field that can hold any value", async () => {
    await readMessages({ where: { conversationId }, orderBy: [{ createdAt: "desc" }] });

    const args = db.message.findMany.mock.calls[0][0];
    expect(args.omit).toEqual({ content: true });
    expect(args.select).toBeUndefined();
  });

  it("passes the caller's query through untouched", async () => {
    const where = { conversationId, AND: [{ OR: [{ deletedAt: null }] }] };
    const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];

    await readMessages({ where, orderBy, distinct: ["conversationId"], take: 11 });

    const args = db.message.findMany.mock.calls[0][0];
    expect(args.where).toBe(where);
    expect(args.orderBy).toBe(orderBy);
    expect(args.distinct).toEqual(["conversationId"]);
    expect(args.take).toBe(11);
  });
});

describe("the rows it returns", () => {
  it("keeps every row in the query's order", async () => {
    const { rows: read } = await readMessages({ where: { conversationId } });

    expect(read.map((row) => row.id)).toEqual(rows.map((row) => row.id));
  });

  it("returns text as stored, and a body that is not text as null", async () => {
    const { rows: read, coerced } = await readMessages({ where: { conversationId } });

    expect(read.map((row) => row.content)).toEqual([null, "still there", "also still there"]);
    expect([...coerced]).toEqual([poisoned.id]);
  });

  it("logs the id of the row it coerced, and says what was stored", async () => {
    await readMessages({ where: { conversationId } });

    const lines = loggedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(poisoned.id);
    expect(lines[0]).toContain(conversationId);
    expect(lines[0]).toContain("object");
  });

  it("does not report a body that is legitimately null as an integrity problem", async () => {
    const withNull = [{ ...oldest, content: null }];
    db.message.findMany.mockResolvedValue(withNull);
    db.message.aggregateRaw.mockImplementation(storedContentAnswer(withNull));

    const { rows: read, coerced } = await readMessages({ where: { conversationId } });

    expect(read[0].content).toBeNull();
    expect(coerced.size).toBe(0);
    expect(loggedLines()).toEqual([]);
  });

  it("logs nothing when every body is text", async () => {
    const clean = [newest, oldest];
    db.message.findMany.mockResolvedValue(clean);
    db.message.aggregateRaw.mockImplementation(storedContentAnswer(clean));

    await readMessages({ where: { conversationId } });

    expect(loggedLines()).toEqual([]);
  });

  it("throws rather than returning a page of blank bodies when the raw read is malformed", async () => {
    db.message.aggregateRaw.mockResolvedValue({ ok: 0 });

    await expect(readMessages({ where: { conversationId } })).rejects.toThrow(/rather than a list of documents/);
  });

  it("keeps a row whose document was deleted between the two reads, and reports it as unavailable", async () => {
    // The window the module does not close: the typed read answered with the row
    // and the raw read, run after a delete, has no document for it. The row must
    // not disappear from the page and must not be reported as a non-text body.
    db.message.aggregateRaw.mockImplementation(storedContentAnswer(rows.filter((row) => row.id !== poisoned.id)));

    const { rows: read, coerced, unavailable } = await readMessages({ where: { conversationId } });

    expect(read.map((row) => row.id)).toEqual(rows.map((row) => row.id));
    expect(read[0].content).toBeNull();
    expect([...unavailable]).toEqual([poisoned.id]);
    expect(coerced.size).toBe(0);
    expect(loggedLines().some((line) => line.includes(poisoned.id) && line.includes("deleted"))).toBe(true);
  });

  it("does not run the raw read at all when the query matched nothing", async () => {
    db.message.findMany.mockResolvedValue([]);

    const { rows: read } = await readMessages({ where: { conversationId } });

    expect(read).toEqual([]);
    expect(db.message.aggregateRaw).not.toHaveBeenCalled();
  });
});

describe("the inbox list", () => {
  const inbox = async () => {
    db.conversationGroup.findMany.mockResolvedValue([
      { id: conversationId, participantIds: [buyerId, sellerId], updatedAt: at(5) },
    ]);
    db.participant.findMany.mockResolvedValue([
      { conversationId, sellerId, lastSeenAt: null },
    ]);
    db.sellers.findMany.mockResolvedValue([{ id: sellerId, shop: { name: "Shop", avatar: null } }]);

    const res = makeRes();
    const next = jest.fn();
    await getUserConversations({ role: "user", user: { id: buyerId } }, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0].conversations[0];
  };

  it("still returns the conversation when its newest message cannot be shown", async () => {
    db.message.findMany.mockResolvedValue([poisoned]);

    const conversation = await inbox();

    expect(conversation.conversationId).toBe(conversationId);
    expect(conversation.lastMessage).toBe(UNSHOWABLE);
  });

  it("shows the newest line as before when it is text", async () => {
    db.message.findMany.mockResolvedValue([newest]);

    const conversation = await inbox();

    expect(conversation.lastMessage).toBe("still there");
  });
});

describe("the thread", () => {
  it("returns the poisoned row as a placeholder with the other messages intact", async () => {
    db.conversationGroup.findUnique.mockResolvedValue({
      id: conversationId,
      participantIds: [buyerId, sellerId],
    });
    db.participant.findFirst.mockResolvedValue({ conversationId, sellerId, lastSeenAt: null });
    db.sellers.findUnique.mockResolvedValue({ id: sellerId, shop: { name: "Shop", avatar: null } });

    const res = makeRes();
    const next = jest.fn();
    await fetchMessages(
      { role: "user", user: { id: buyerId }, params: { conversationId }, query: {} },
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.messages.map((message: any) => message.content)).toEqual([
      null,
      "still there",
      "also still there",
    ]);
  });
});

describe("the preview line", () => {
  const read = (coerced: string[], unavailable: string[] = []) => ({
    rows: [],
    coerced: new Set(coerced),
    unavailable: new Set(unavailable),
  });

  it("says what the thread says for a row whose body was coerced", () => {
    expect(conversationPreview(read([poisoned.id]), { id: poisoned.id, content: null })).toBe(UNSHOWABLE);
  });

  it("does not call a conversation empty when its row was deleted between the two reads", () => {
    expect(conversationPreview(read([], [poisoned.id]), { id: poisoned.id, content: null })).toBe(UNSHOWABLE);
  });

  it("keeps the old line for a thread with no messages", () => {
    expect(conversationPreview(read([]), undefined)).toBe("Say something to start a conversation");
  });

  it("keeps the old line for a row whose body is empty", () => {
    expect(conversationPreview(read([]), { id: newest.id, content: "" })).toBe(
      "Say something to start a conversation",
    );
  });

  it("returns the text it was given", () => {
    expect(conversationPreview(read([]), { id: newest.id, content: "hi" })).toBe("hi");
  });
});

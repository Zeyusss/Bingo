// Row 307: paging a thread by offset has no stable order, so a message can be
// skipped with nothing failing.
//
// `findMany({ skip: (page - 1) * pageSize, take: pageSize + 1 })` orders by
// createdAt alone. Two things follow. A message that arrives between the page-one
// and page-two requests shifts the window, and rows written in the same
// millisecond have no order of their own between two queries - so a row can land
// on neither page. The reader never sees it, and no error is raised anywhere.
//
// The page now hands the client the last row it has and starts the next page
// strictly older than that pair. The acceptance test is the row's own: seed
// eleven messages, read page one, write a twelfth, read page two, and every
// seeded id has to appear exactly once across the two pages.
//
// The database is a fake, but not a stub of the answer: it evaluates the where,
// the orderBy and skip/take the way the client does, so a query that loses rows
// loses them here too.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: { findMany: jest.fn(), aggregateRaw: jest.fn() },
    conversationGroup: { findUnique: jest.fn() },
    participant: { findFirst: jest.fn() },
    sellers: { findUnique: jest.fn() },
    users: { findUnique: jest.fn() },
  },
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { sadd: jest.fn(), srem: jest.fn(), scard: jest.fn(), del: jest.fn(), get: jest.fn() },
}));

jest.mock("@packages/libs/redis/message.redis", () => ({
  clearSeenMessages: jest.fn(),
  clearUnseenCount: jest.fn(),
  isOnlineKey: jest.fn(),
  getUnseenCount: jest.fn(),
  unseenMessageKey: jest.fn(),
}));

jest.mock("../../apps/chatting-service/src/presence-lease", () => ({
  isIdentityOnline: jest.fn(async () => true),
  acquireLease: jest.fn(),
  refreshLease: jest.fn(),
  releaseLease: jest.fn(),
}));

jest.mock("../../apps/chatting-service/src/live-events", () => ({
  pushToParticipants: jest.fn(),
  registerLiveSender: jest.fn(),
}));

jest.mock("@packages/error-handler", () => ({
  AuthError: class AuthError extends Error {},
  ForbiddenError: class ForbiddenError extends Error {},
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
  BadRequestError: class BadRequestError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import { storedContentAnswer } from "../support/message-content-fake";
import {
  fetchMessages,
  fetchSellerMessages,
} from "../../apps/chatting-service/src/controllers/chatting";

const db = prisma as any;
const conversationId = "64b7f0f0f0f0f0f0f0f0f001";
const buyerId = "64b7f0f0f0f0f0f0f0f0f002";
const sellerId = "64b7f0f0f0f0f0f0f0f0f003";

const id = (n: number) => `64b7f0f0f0f0f0f0f0f0f0${String(n).padStart(2, "0")}`;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 6, 9, minute, 0));

let rows: any[] = [];

// --- a small, faithful stand-in for the message collection -------------------
// Dates compare as instants; anything else - an id, a string - compares as
// itself. Both sides of a comparison are the same kind here: the cursor carries a
// Date for createdAt and a 24-hex string for id. Running the id through Date as
// well would compare Invalid Date against Invalid Date, which is false both ways,
// so the id half of a cursor clause could never match inside the fake and a
// clause pointing the wrong direction could not be told apart from the right one.
const compareValues = (value: any, bound: any): number => {
  const left = value instanceof Date ? value.getTime() : value;
  const right = bound instanceof Date ? bound.getTime() : bound;
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

const conditionHolds = (row: any, field: string, condition: any): boolean => {
  const value = row[field];
  if (condition === null) return value === null || value === undefined;
  if (condition instanceof Date) {
    return value instanceof Date && value.getTime() === condition.getTime();
  }
  if (typeof condition === "object") {
    if ("isSet" in condition) return condition.isSet ? value != null : value == null;
    if ("lt" in condition) return value != null && compareValues(value, condition.lt) < 0;
    if ("gt" in condition) return value != null && compareValues(value, condition.gt) > 0;
  }
  return value === condition;
};

const matchesWhere = (row: any, where: any): boolean => {
  if (!where) return true;
  for (const [key, value] of Object.entries(where)) {
    if (key === "AND") {
      const clauses = Array.isArray(value) ? value : [value];
      if (!clauses.every((clause) => matchesWhere(row, clause))) return false;
      continue;
    }
    if (key === "OR") {
      const clauses = Array.isArray(value) ? value : [value];
      if (!clauses.some((clause) => matchesWhere(row, clause))) return false;
      continue;
    }
    if (!conditionHolds(row, key, value)) return false;
  }
  return true;
};

const ordered = (list: any[], orderBy: any) => {
  const clauses = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  return [...list].sort((a, b) => {
    for (const clause of clauses) {
      const [field, direction] = Object.entries(clause)[0] as [string, string];
      const left = a[field] instanceof Date ? a[field].getTime() : a[field];
      const right = b[field] instanceof Date ? b[field].getTime() : b[field];
      if (left === right) continue;
      return (left < right ? -1 : 1) * (direction === "desc" ? -1 : 1);
    }
    return 0;
  });
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const readPage = async (query: Record<string, string>) => {
  const res = makeRes();
  const next = jest.fn();
  await fetchMessages(
    { role: "user", user: { id: buyerId }, params: { conversationId }, query },
    res,
    next,
  );
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0];
};

beforeEach(() => {
  jest.clearAllMocks();
  rows = Array.from({ length: 11 }, (_, index) => ({
    id: id(index + 1),
    conversationId,
    createdAt: at(index),
    content: `message ${index + 1}`,
    deletedAt: null,
  }));

  db.message.findMany.mockImplementation(async ({ where, orderBy, skip, take }: any) =>
    ordered(rows.filter((row) => matchesWhere(row, where)), orderBy).slice(
      skip ?? 0,
      take === undefined ? undefined : (skip ?? 0) + take,
    ),
  );
  // Row 119: the page's bodies come from the raw documents, read with the
  // pipeline message-read.ts sends, over the same rows the fake above pages.
  db.message.aggregateRaw.mockImplementation(storedContentAnswer(rows));
  db.conversationGroup.findUnique.mockResolvedValue({
    id: conversationId,
    participantIds: [buyerId, sellerId],
  });
  db.participant.findFirst.mockResolvedValue({ sellerId, lastSeenAt: null });
  db.sellers.findUnique.mockResolvedValue({ id: sellerId, shop: { name: "Shop", avatar: null } });
  db.users.findUnique.mockResolvedValue({ id: buyerId, name: "Buyer", avatar: null, lastSeenAt: null });
});

describe("row 307: a page of a thread starts after the last row the reader has", () => {
  it("a message that arrives mid-read is not allowed to shift a row off both pages", async () => {
    // Page one, as the reader opens the thread: the newest ten of eleven.
    const first = await readPage({ page: "1" });
    expect(first.messages).toHaveLength(10);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));

    // A twelfth message arrives while they are reading. Under offset paging the
    // window moves by one and the oldest row of page one reappears on page two
    // while the last row is pushed out; with a cursor the boundary does not move.
    rows.push({
      id: id(12),
      conversationId,
      createdAt: at(11),
      content: "message 12",
      deletedAt: null,
    });

    const second = await readPage({ cursor: first.nextCursor });
    expect(second.hasMore).toBe(false);

    const seen = [...first.messages, ...second.messages].map((message: any) => message.id);
    const seeded = Array.from({ length: 11 }, (_, index) => id(index + 1));
    expect([...seen].sort()).toEqual([...seeded].sort());
    expect(seen).toHaveLength(new Set(seen).size);
    // And the new message is not smuggled in above the reader's position.
    expect(seen).not.toContain(id(12));
  });

  it("orders by id as well as createdAt, and the id half of the cursor decides a tie at the boundary", async () => {
    // The oldest two rows are written in the same millisecond, and the newer of
    // the two is the tenth row - the last row of page one, which is the cursor.
    // The second page can then only be reached through the id half of the cursor:
    // on createdAt alone both rows sit on the same side of the boundary, so the
    // older one would land on neither page. A cursor whose id clause pointed the
    // wrong way would lose it the same way.
    rows[0].createdAt = at(1);
    rows[1].createdAt = at(1);

    const first = await readPage({ page: "1" });

    const orderBy = db.message.findMany.mock.calls[0][0].orderBy;
    expect(orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);

    // The boundary really is the tie: the cursor row shares its millisecond with
    // a row on the other side of it, and it is the higher id of the pair.
    expect(first.messages).toHaveLength(10);
    expect(first.messages.at(-1).id).toBe(id(2));
    expect(first.messages.at(-1).createdAt).toEqual(at(1));
    expect(first.nextCursor).toBe(`${at(1).toISOString()}|${id(2)}`);

    const second = await readPage({ cursor: first.nextCursor });
    expect(second.messages.map((message: any) => message.id)).toEqual([id(1)]);
    expect(second.hasMore).toBe(false);

    const seen = [...first.messages, ...second.messages].map((message: any) => message.id);
    expect(seen).toHaveLength(new Set(seen).size);
    expect(seen).toHaveLength(11);
  });

  it("falls back to the page number when the cursor is missing or malformed", async () => {
    // A cursor is opaque and comes back from our own page; anything else is
    // treated as absent rather than trusted or refused.
    const byNumber = await readPage({ page: "2" });
    expect(byNumber.messages.map((message: any) => message.id)).toEqual([id(1)]);

    for (const bad of ["not-a-cursor", "2026-12-06T09:00:00.000Z|not-an-id", "|"]) {
      const fallback = await readPage({ page: "2", cursor: bad });
      expect(fallback.messages.map((message: any) => message.id)).toEqual([id(1)]);
    }
  });

  it("gives the seller read the same order, and leaves its paging alone", async () => {
    // The seller's offset paging is untouched - making it keyset means its
    // client sending a cursor, which is its own change - but the tiebreaker is
    // literally the same orderBy, so it goes in with this one.
    const res = makeRes();
    const next = jest.fn();
    db.conversationGroup.findUnique.mockResolvedValue({
      id: conversationId,
      participantIds: [buyerId, sellerId],
    });
    db.participant.findFirst.mockResolvedValue({ userId: buyerId, lastSeenAt: null });
    await fetchSellerMessages(
      { seller: { id: sellerId }, params: { conversationId }, query: { page: "1" } },
      res,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    const call = db.message.findMany.mock.calls.at(-1)[0];
    expect(call.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(call.skip).toBe(0);
    expect(res.json.mock.calls[0][0].nextCursor).toBeUndefined();
  });
});

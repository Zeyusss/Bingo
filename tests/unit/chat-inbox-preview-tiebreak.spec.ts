// Row 385: the conversation list's last-message preview had no tiebreaker.
//
// `distinct: ["conversationId"]` with `orderBy: { createdAt: "desc" }` and no
// `id` leaves two messages written in the same millisecond in no order of their
// own. Whichever the query happened to return first became the preview, so the
// inbox could show the older line as the last message - and the buyer's query
// and the seller's are separate queries, so they could disagree about which
// line that is. The pager itself already orders by [{ createdAt: "desc" },
// { id: "desc" }]; the list now does too.
//
// The fake is not a stub of the answer: it applies the where, the orderBy and
// the distinct the way the client does, including that a stable sort leaves
// rows with equal createdAt in the order they arrived. So a query with no
// tiebreaker really does depend on arrival order here, and the same seed in two
// arrival orders has to produce one answer.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    conversationGroup: { findMany: jest.fn() },
    participant: { findMany: jest.fn() },
    message: { findMany: jest.fn(), aggregateRaw: jest.fn() },
    sellers: { findMany: jest.fn() },
    users: { findMany: jest.fn() },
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
import { storedContentAnswer } from "../support/message-content-fake";
import {
  getSellerConversations,
  getUserConversations,
} from "../../apps/chatting-service/src/controllers/chatting";

const db = prisma as any;

const SAME_INSTANT = new Date("2026-12-06T09:00:00.000Z");
const olderId = "64b7f0f0f0f0f0f0f0f0f0a01";
const newerId = "64b7f0f0f0f0f0f0f0f0f0b02";

// Two messages in one conversation, written in the same millisecond.
const older = {
  id: olderId,
  conversationId: "c1",
  content: "written first, lower id",
  createdAt: SAME_INSTANT,
  deletedAt: null,
};
const newer = {
  id: newerId,
  conversationId: "c1",
  content: "written second, higher id",
  createdAt: SAME_INSTANT,
  deletedAt: null,
};

const ordered = (rows: any[], orderBy: any) => {
  const clauses = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  return [...rows].sort((a, b) => {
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

const distinctBy = (rows: any[], fields: string[]) => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = fields.map((field) => row[field]).join("\u0000");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const answerWith = (rows: any[]) => {
  db.message.findMany.mockImplementation(async ({ orderBy, distinct }: any) => {
    const sorted = ordered(rows, orderBy);
    return distinct ? distinctBy(sorted, distinct) : sorted;
  });
  // Row 119: the body comes from the raw document, read with the pipeline
  // message-read.ts sends, over the same rows.
  db.message.aggregateRaw.mockImplementation(storedContentAnswer(rows));
};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const buyerPreview = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getUserConversations({ role: "user", user: { id: "u1" } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0].conversations[0];
};

const sellerPreview = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getSellerConversations({ role: "seller", seller: { id: "s1" } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0].conversations[0];
};

beforeEach(() => {
  jest.clearAllMocks();
  db.conversationGroup.findMany.mockResolvedValue([
    { id: "c1", participantIds: ["u1", "s1"], updatedAt: SAME_INSTANT },
  ]);
  db.sellers.findMany.mockResolvedValue([{ id: "s1", shop: { name: "Shop", avatar: null } }]);
  db.users.findMany.mockResolvedValue([{ id: "u1", name: "Buyer", avatar: null }]);
});

describe("the buyer's inbox preview", () => {
  it("names the same last message whichever order the rows arrive in", async () => {
    db.participant.findMany.mockResolvedValue([
      { conversationId: "c1", sellerId: "s1", lastSeenAt: null },
    ]);

    answerWith([older, newer]);
    const first = await buyerPreview();

    answerWith([newer, older]);
    const second = await buyerPreview();

    // The higher id is the later write inside the same millisecond, so it is the
    // preview - in both arrival orders.
    expect(first.lastMessage).toBe("written second, higher id");
    expect(second.lastMessage).toBe(first.lastMessage);
  });
});

describe("the seller's inbox preview", () => {
  it("names the same last message whichever order the rows arrive in", async () => {
    db.participant.findMany.mockResolvedValue([
      { conversationId: "c1", userId: "u1", lastSeenAt: null },
    ]);

    answerWith([older, newer]);
    const first = await sellerPreview();

    answerWith([newer, older]);
    const second = await sellerPreview();

    expect(first.lastMessage).toBe("written second, higher id");
    expect(second.lastMessage).toBe(first.lastMessage);
  });
});

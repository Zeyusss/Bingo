// Row 387, on the payload a person actually reads: the inbox list.
//
// isIdentityOnline returned false when Redis failed, and getUserConversations
// and getSellerConversations copied it straight into the response, so during a
// Redis outage every counterparty in every inbox read as offline. Row 384 is the
// same mistake in the same payload: getUnseenCount returned 0 on a failed read
// and the list published it as "nothing unread".
//
// The fix is the field, not the value: when the read did not happen, the field
// is left out. Nothing in the UI types the field as required - the inbox pages
// hold the list as any[] and read chat.seller?.isOnline and chat?.unreadCount > 0,
// so an absent field draws no dot and no badge, which is the honest rendering of
// "unknown" - and that is why the contract is documented rather than enforced.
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
  getUnseenCount: jest.fn(),
  unseenMessageKey: jest.fn(),
}));

jest.mock("../../apps/chatting-service/src/presence-lease", () => ({
  __esModule: true,
  isIdentityOnline: jest.fn(),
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
import { getUnseenCount } from "@packages/libs/redis/message.redis";
import { isIdentityOnline } from "../../apps/chatting-service/src/presence-lease";
import {
  getSellerConversations,
  getUserConversations,
} from "../../apps/chatting-service/src/controllers/chatting";

const db = prisma as any;
const online = isIdentityOnline as jest.Mock;
const unread = getUnseenCount as jest.Mock;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const readBuyerInbox = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getUserConversations({ role: "user", user: { id: "u1" } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0].conversations;
};

const readSellerInbox = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getSellerConversations({ role: "seller", seller: { id: "s1" } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.json.mock.calls[0][0].conversations;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.conversationGroup.findMany.mockResolvedValue([
    { id: "c1", participantIds: ["u1", "s1"], updatedAt: new Date("2026-12-06T09:00:00Z") },
  ]);
  // Row 119: the read takes the body from the raw document, so the fake answers
  // the same pipeline message-read.ts sends, over the same rows.
  const messages = [
    {
      id: "64b7f0f0f0f0f0f0f0f0f0c01",
      conversationId: "c1",
      content: "hello",
      createdAt: new Date("2026-12-06T09:01:00Z"),
    },
  ];
  db.message.findMany.mockResolvedValue(messages);
  db.message.aggregateRaw.mockImplementation(storedContentAnswer(messages));
  db.sellers.findMany.mockResolvedValue([
    { id: "s1", shop: { name: "Shop", avatar: null } },
  ]);
  db.users.findMany.mockResolvedValue([{ id: "u1", name: "Buyer", avatar: null }]);
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("the buyer's inbox", () => {
  it("leaves both fields out when neither read happened", async () => {
    db.participant.findMany.mockResolvedValue([{ conversationId: "c1", sellerId: "s1", lastSeenAt: null }]);
    online.mockResolvedValue(undefined);
    unread.mockResolvedValue(undefined);

    const body = await readBuyerInbox();

    expect("isOnline" in body[0].seller).toBe(false);
    expect("unreadCount" in body[0]).toBe(false);
  });

  it("sends both when the reads worked, so the assertion above is not vacuous", async () => {
    db.participant.findMany.mockResolvedValue([{ conversationId: "c1", sellerId: "s1", lastSeenAt: null }]);
    online.mockResolvedValue(true);
    unread.mockResolvedValue(2);

    const body = await readBuyerInbox();

    expect(body[0].seller.isOnline).toBe(true);
    expect(body[0].unreadCount).toBe(2);
  });

  it("still says offline when the read worked and the answer was offline", async () => {
    db.participant.findMany.mockResolvedValue([{ conversationId: "c1", sellerId: "s1", lastSeenAt: null }]);
    online.mockResolvedValue(false);
    unread.mockResolvedValue(0);

    const body = await readBuyerInbox();

    expect(body[0].seller.isOnline).toBe(false);
    expect(body[0].unreadCount).toBe(0);
  });
});

describe("the seller's inbox", () => {
  it("leaves both fields out when neither read happened", async () => {
    db.participant.findMany.mockResolvedValue([{ conversationId: "c1", userId: "u1", lastSeenAt: null }]);
    online.mockResolvedValue(undefined);
    unread.mockResolvedValue(undefined);

    const body = await readSellerInbox();

    expect("isOnline" in body[0].user).toBe(false);
    expect("unreadCount" in body[0]).toBe(false);
  });

  it("sends both when the reads worked", async () => {
    db.participant.findMany.mockResolvedValue([{ conversationId: "c1", userId: "u1", lastSeenAt: null }]);
    online.mockResolvedValue(true);
    unread.mockResolvedValue(5);

    const body = await readSellerInbox();

    expect(body[0].user.isOnline).toBe(true);
    expect(body[0].unreadCount).toBe(5);
  });
});

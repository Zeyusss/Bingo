// Taking a chat message back: hidden from both sides of the conversation,
// kept in the database for an admin reviewing a dispute.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    message: { findUnique: jest.fn(), update: jest.fn() },
    conversationGroup: { findUnique: jest.fn() },
  },
}));

// The client behind the real module, so requiring it does not open a connection.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    sadd: jest.fn(),
    srem: jest.fn(),
    scard: jest.fn(),
    del: jest.fn(),
    expire: jest.fn(),
    get: jest.fn(),
  },
}));

// The real formatter, so the expectation is the member the write path builds
// rather than a copy of its format that can drift from it.
jest.mock("@packages/libs/redis/message.redis", () => ({
  ...jest.requireActual("@packages/libs/redis/message.redis"),
  clearSeenMessages: jest.fn(),
  clearUnseenCount: jest.fn(),
  isOnlineKey: jest.fn(),
  getUnseenCount: jest.fn(),
}));

// Row 382: the frame leaves through the live bus, not through a sender this
// process registered. Mocked at that boundary so this spec is about what the
// controller hands the bus; chat-bus-presence.spec.ts is the one that proves a
// socket on another replica receives it.
jest.mock("../../apps/chatting-service/src/live-bus", () => ({
  publishLive: jest.fn(),
  deliverLocal: jest.fn(),
}));

jest.mock("@packages/error-handler", () => ({
  AuthError: class AuthError extends Error {},
  ForbiddenError: class ForbiddenError extends Error {},
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
}));

import { AuthError, ForbiddenError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import {
  clearSeenMessages,
  unseenMessageKey,
} from "@packages/libs/redis/message.redis";
import { deliverLocal, publishLive } from "../../apps/chatting-service/src/live-bus";
import { deleteMessage } from "../../apps/chatting-service/src/controllers/chatting";

const db = prisma as any;
const messageId = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.message.update.mockResolvedValue({});
  db.conversationGroup.findUnique.mockResolvedValue({ participantIds: ["user-1", "seller-1"] });
});

describe("deleteMessage", () => {
  it("hides the sender's own message and records who took it back", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-1",
      senderType: "user",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, res, jest.fn());

    expect(db.message.update).toHaveBeenCalledWith({
      where: { id: messageId },
      // Row 119: the update names the field it wants back, so the row it returns
      // is not deserialized with a body that may not be text.
      select: { id: true },
      data: { deletedAt: expect.any(Date), deletedBy: "user-1" },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses someone else's message", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-2",
      senderType: "user",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const next = jest.fn();
    const res = makeRes();

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, res, next);

    expect(next).toHaveBeenCalled();
    expect(db.message.update).not.toHaveBeenCalled();
  });

  it("answers 404 for a message that does not exist", async () => {
    db.message.findUnique.mockResolvedValue(null);
    const next = jest.fn();

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, makeRes(), next);

    expect(next).toHaveBeenCalled();
    expect(db.message.update).not.toHaveBeenCalled();
  });

  it("treats a second delete as done, not as an error", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-1",
      senderType: "user",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: new Date(),
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, res, jest.fn());

    expect(db.message.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("lets a signed-in person with both identities take back the message they sent as the seller", async () => {
    // isAuthenticated fills req.user and req.seller when the token carries
    // both; reading only the first id refused this person their own message.
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "seller-1",
      senderType: "seller",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage(
      {
        params: { messageId },
        role: "seller",
        user: { id: "user-1" },
        seller: { id: "seller-1" },
      } as any,
      res,
      jest.fn(),
    );

    expect(db.message.update).toHaveBeenCalledWith({
      where: { id: messageId },
      // Row 119: the update names the field it wants back, so the row it returns
      // is not deserialized with a body that may not be text.
      select: { id: true },
      data: { deletedAt: expect.any(Date), deletedBy: "seller-1" },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("still refuses a message sent by an unrelated account when both identities are present", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-9",
      senderType: "user",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const next = jest.fn();

    await deleteMessage(
      {
        params: { messageId },
        role: "user",
        user: { id: "user-1" },
        seller: { id: "seller-1" },
      } as any,
      makeRes(),
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(db.message.update).not.toHaveBeenCalled();
  });

  it("lets a seller delete their own message too", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "seller-1",
      senderType: "seller",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, role: "seller", seller: { id: "seller-1" } } as any, res, jest.fn());

    expect(db.message.update).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("publishes the deletion on the live bus, so a socket on another replica hears it", async () => {
    (publishLive as jest.Mock).mockResolvedValue(true);
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      conversationId: "conv-1",
      senderId: "user-1",
      senderType: "user",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, makeRes(), jest.fn());

    // Both identities of both participants: the same account can be a buyer and
    // a seller, and the socket may be registered under either key.
    const [keys, payload] = (publishLive as jest.Mock).mock.calls[0];
    expect(keys).toEqual(expect.arrayContaining(["user_user-1", "seller_user-1", "user_seller-1", "seller_seller-1"]));
    expect(JSON.parse(payload)).toEqual({
      type: "MESSAGE_DELETED",
      payload: { conversationId: "conv-1", messageId },
    });
    // The bus reaches this process too, through its own subscription, so a local
    // send as well would deliver the frame twice.
    expect(deliverLocal).not.toHaveBeenCalled();
  });

  it("falls back to this process's own sockets when the bus is not active", async () => {
    (publishLive as jest.Mock).mockResolvedValue(false);
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      conversationId: "conv-1",
      senderId: "user-1",
      senderType: "user",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, makeRes(), jest.fn());

    // A single replica, or Redis down: nobody will bring the frame back, so the
    // sockets this process holds have to be written to directly.
    const [keys, payload] = (deliverLocal as jest.Mock).mock.calls[0];
    expect(keys).toEqual(expect.arrayContaining(["user_user-1", "seller_seller-1"]));
    expect(JSON.parse(payload)).toEqual({
      type: "MESSAGE_DELETED",
      payload: { conversationId: "conv-1", messageId },
    });
  });

  it("still answers 200 when the publish itself fails", async () => {
    (publishLive as jest.Mock).mockRejectedValue(new Error("redis down"));
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      conversationId: "conv-1",
      senderId: "user-1",
      senderType: "user",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, res, jest.fn());

    // The row is already updated; a live frame is best effort.
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("still answers 200 when the push fails", async () => {
    db.conversationGroup.findUnique.mockRejectedValue(new Error("db down"));
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      conversationId: "conv-1",
      senderId: "user-1",
      senderType: "user",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("clears the badge for a message deleted before anyone rendered it", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-1",
      senderType: "user",
      conversationId: "conv-1",
      createdAt: new Date("2026-12-06T09:00:00.000Z"),
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, role: "user", user: { id: "user-1" } } as any, res, jest.fn());

    // The member was added when the message was sent, and a deleted message
    // never appears in a rendered page, so no client can ever name its key. The
    // delete is the only place that can take it back out - without this the
    // thread opens empty and still says one, for as long as later messages keep
    // refreshing the set's TTL.
    const key = unseenMessageKey("user", "user-1", "2026-12-06T09:00:00.000Z");
    expect(clearSeenMessages).toHaveBeenCalledWith("user", "conv-1", [key]);
    expect(clearSeenMessages).toHaveBeenCalledWith("seller", "conv-1", [key]);
  });
});

// The case the twelve above could not carry: a request that holds both
// identities, acting on the one that did not send the message.
//
// isAuthenticated loads the seller cookie and the user cookie together on
// purpose, and sets req.role to the role the request is acting as. The guard
// used to collect every identity the request carried and ask whether the set
// contained the sender, so a seller-role request on a message the buyer sent
// answered 200 because the buyer's cookie rode along. Measured on master
// 6d2bea1a before the fix.
it("refuses a seller-role request on the buyer's message, with both identities present", async () => {
  db.message.findUnique.mockResolvedValue({
    id: messageId,
    senderId: "user-1",
    senderType: "user",
    conversationId: "conv-1",
    createdAt: new Date("2026-12-06T09:00:00.000Z"),
    deletedAt: null,
  });
  const next = jest.fn();
  const res = makeRes();

  await deleteMessage(
    {
      params: { messageId },
      role: "seller",
      user: { id: "user-1" },
      seller: { id: "seller-1" },
    } as any,
    res,
    next,
  );

  expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
  expect(db.message.update).not.toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalled();
});

it("answers 401 when the request names no role, rather than guessing one", async () => {
  db.message.findUnique.mockResolvedValue({
    id: messageId,
    senderId: "user-1",
    senderType: "user",
    conversationId: "conv-1",
    createdAt: new Date("2026-12-06T09:00:00.000Z"),
    deletedAt: null,
  });
  const next = jest.fn();

  await deleteMessage(
    { params: { messageId }, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
    makeRes(),
    next,
  );

  expect(next).toHaveBeenCalledWith(expect.any(AuthError));
  expect(db.message.update).not.toHaveBeenCalled();
});

// The senderType half of the guard: the acting role has to agree with the role
// the row says sent it, not only with the id. Without this, a row whose id
// happens to match the caller's id under the other role would pass.
it("refuses when the row's senderType disagrees with the role the request acts as", async () => {
  db.message.findUnique.mockResolvedValue({
    id: messageId,
    senderId: "user-1",
    senderType: "seller",
    conversationId: "conv-1",
    createdAt: new Date("2026-12-06T09:00:00.000Z"),
    deletedAt: null,
  });
  const next = jest.fn();

  await deleteMessage(
    { params: { messageId }, role: "user", user: { id: "user-1" } } as any,
    makeRes(),
    next,
  );

  expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
  expect(db.message.update).not.toHaveBeenCalled();
});

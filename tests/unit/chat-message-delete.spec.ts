// Taking a chat message back: hidden from both sides of the conversation,
// kept in the database for an admin reviewing a dispute.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { message: { findUnique: jest.fn(), update: jest.fn() } },
}));

jest.mock("@packages/libs/redis/message.redis", () => ({
  clearUnseenCount: jest.fn(),
  isOnlineKey: jest.fn(),
  getUnseenCount: jest.fn(),
}));

jest.mock("@packages/error-handler", () => ({
  AuthError: class AuthError extends Error {},
  ForbiddenError: class ForbiddenError extends Error {},
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
}));

import prisma from "@packages/libs/prisma";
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
});

describe("deleteMessage", () => {
  it("hides the sender's own message and records who took it back", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-1",
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, user: { id: "user-1" } } as any, res, jest.fn());

    expect(db.message.update).toHaveBeenCalledWith({
      where: { id: messageId },
      data: { deletedAt: expect.any(Date), deletedBy: "user-1" },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses someone else's message", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-2",
      deletedAt: null,
    });
    const next = jest.fn();
    const res = makeRes();

    await deleteMessage({ params: { messageId }, user: { id: "user-1" } } as any, res, next);

    expect(next).toHaveBeenCalled();
    expect(db.message.update).not.toHaveBeenCalled();
  });

  it("answers 404 for a message that does not exist", async () => {
    db.message.findUnique.mockResolvedValue(null);
    const next = jest.fn();

    await deleteMessage({ params: { messageId }, user: { id: "user-1" } } as any, makeRes(), next);

    expect(next).toHaveBeenCalled();
    expect(db.message.update).not.toHaveBeenCalled();
  });

  it("treats a second delete as done, not as an error", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-1",
      deletedAt: new Date(),
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, user: { id: "user-1" } } as any, res, jest.fn());

    expect(db.message.update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("lets a signed-in person with both identities take back the message they sent as the seller", async () => {
    // isAuthenticated fills req.user and req.seller when the token carries
    // both; reading only the first id refused this person their own message.
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "seller-1",
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage(
      { params: { messageId }, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
      res,
      jest.fn(),
    );

    expect(db.message.update).toHaveBeenCalledWith({
      where: { id: messageId },
      data: { deletedAt: expect.any(Date), deletedBy: "seller-1" },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("still refuses a message sent by an unrelated account when both identities are present", async () => {
    db.message.findUnique.mockResolvedValue({
      id: messageId,
      senderId: "user-9",
      deletedAt: null,
    });
    const next = jest.fn();

    await deleteMessage(
      { params: { messageId }, user: { id: "user-1" }, seller: { id: "seller-1" } } as any,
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
      deletedAt: null,
    });
    const res = makeRes();

    await deleteMessage({ params: { messageId }, seller: { id: "seller-1" } } as any, res, jest.fn());

    expect(db.message.update).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

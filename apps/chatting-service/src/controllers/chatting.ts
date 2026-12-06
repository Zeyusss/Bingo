import {
  AuthError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { pushToParticipants } from "../live-events";
import {
  clearSeenMessages,
  getUnseenCount,
  unseenMessageKey,
} from "@packages/libs/redis/message.redis";
import { isIdentityOnline } from "../presence-lease";
import { NextFunction, Response } from "express";
import { unset } from "@packages/libs/mongo/unset";
import { pathParam } from "@packages/middleware/params";

// Paging a thread by offset has no stable order. A message that arrives between
// the page-one and page-two requests shifts the window by one, and rows written
// in the same millisecond have no order at all between two queries, so a row can
// land on neither page - the reader never sees it and nothing fails. The cursor
// is the last row the reader has: the next page starts strictly older than it,
// so nothing that arrives while they read can move the boundary.
//
// The window also moves the other way. A row soft-deleted between the two
// requests leaves the result short by one, and the row that shifts up is skipped
// without a word - a loss rather than a duplicate, and live, because
// unset("deletedAt") is part of the where. Keyset is immune to both directions.
//
// The pair is (createdAt, id) because createdAt alone is not unique.
const encodeMessageCursor = (message: { id: string; createdAt: Date | string }) =>
  `${new Date(message.createdAt).toISOString()}|${message.id}`;

const decodeMessageCursor = (raw: unknown) => {
  if (typeof raw !== "string") return null;
  const separator = raw.lastIndexOf("|");
  if (separator <= 0) return null;
  const createdAt = new Date(raw.slice(0, separator));
  const id = raw.slice(separator + 1);
  // A cursor is opaque to the client, so a malformed one is a bad request from
  // something other than our own page - treated as absent rather than trusted.
  if (Number.isNaN(createdAt.getTime()) || !/^[0-9a-fA-F]{24}$/.test(id)) return null;
  return { createdAt, id };
};

// creating new conv
export const newConversation = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { sellerId } = req.body;
    const userId = req.user?.id;

    if (!sellerId) {
      return next(new ValidationError("Seller Id is required!"));
    }

    if (req.role !== "user" || !userId) {
      return next(new ForbiddenError("Only customers can start a conversation with a seller."));
    }
    if (typeof sellerId !== "string" || !/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return next(new ValidationError("Invalid seller id"));
    }
    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: { id: true },
    });
    if (!seller) {
      return next(new ValidationError("Seller not found"));
    }

    const existingGroup = await prisma.conversationGroup.findFirst({
      where: {
        isGroup: false,
        participantIds: {
          hasEvery: [userId, sellerId],
        },
      },
    });

    if (existingGroup) {
      return res
        .status(200)
        .json({ conversation: existingGroup, isNew: false });
    }

    const newGroup = await prisma.conversationGroup.create({
      data: {
        // No isGroup here: the schema default is already false, and writing the
        // constant made the field look like a feature that gets set (row 318).
        creatorId: userId,
        participantIds: [userId, sellerId],
      },
    });

    await prisma.participant.createMany({
      data: [
        {
          conversationId: newGroup.id,
          userId,
        },
        {
          conversationId: newGroup.id,
          sellerId,
        },
      ],
    });

    // Two requests can pass the check above at the same time and both create a
    // group for the same pair. Keep the older group so the pair ends up with
    // one chat; the loser removes its own group and answers with the winner.
    const twin = await prisma.conversationGroup.findFirst({
      where: {
        isGroup: false,
        participantIds: { hasEvery: [userId, sellerId] },
        id: { not: newGroup.id },
      },
      orderBy: { createdAt: "asc" },
    });
    if (
      twin &&
      (twin.createdAt < newGroup.createdAt ||
        (twin.createdAt.getTime() === newGroup.createdAt.getTime() &&
          twin.id < newGroup.id))
    ) {
      await prisma.participant.deleteMany({
        where: { conversationId: newGroup.id },
      });
      await prisma.conversationGroup.delete({ where: { id: newGroup.id } });
      return res.status(200).json({ conversation: twin, isNew: false });
    }

    return res.status(201).json({ conversation: newGroup, isNew: true });
  } catch (error) {
    return next(error);
  }
};

// get user conv
export const getUserConversations = async (req: any, res: Response, next: NextFunction) => {
  try {
    if (req.role !== "user" || !req.user?.id) {
      return next(new ForbiddenError("Only customers can read their conversations."));
    }
    const userId = req.user.id;

    const conversations = await prisma.conversationGroup.findMany({
      where: { participantIds: { has: userId } },
      orderBy: { updatedAt: "desc" },
    });

    const conversationIds = conversations.map((c) => c.id);

    const [allParticipants, lastMessages] = await Promise.all([
      prisma.participant.findMany({
        where: { conversationId: { in: conversationIds }, sellerId: { not: null } },
      }),
      prisma.message.findMany({
        // A message the sender took back is not the last message of a thread.
        where: { conversationId: { in: conversationIds }, AND: [unset("deletedAt")] },
        // Row 385: id breaks the tie, the same way the pager breaks it
        // ([{ createdAt: "desc" }, { id: "desc" }]). Ordering by createdAt alone
        // leaves two messages written in the same millisecond in no order of
        // their own, so the preview could show the older line as the last
        // message - and the buyer's query and the seller's could disagree about
        // which one that is.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        distinct: ["conversationId"],
      }),
    ]);

    const sellerIds = allParticipants.map((p) => p.sellerId).filter(Boolean) as string[];
    const sellers = await prisma.sellers.findMany({
      where: { id: { in: sellerIds } },
      include: { shop: { include: { avatar: true } } },
    });

    const participantMap = new Map(allParticipants.map((p) => [p.conversationId, p]));
    const sellerMap = new Map(sellers.map((s) => [s.id, s]));
    const lastMessageMap = new Map(lastMessages.map((m) => [m.conversationId, m]));

    // Row 387: the check answers boolean | undefined, and undefined means the
    // read failed. Coercing it with !! here is what turned a Redis outage into
    // every seller reading offline.
    const onlineChecks = await Promise.all(
      allParticipants.map((p) => p.sellerId ? isIdentityOnline("seller", p.sellerId) : Promise.resolve(false))
    );
    const onlineMap = new Map(allParticipants.map((p, i) => [p.sellerId, onlineChecks[i]]));

    const responseData = await Promise.all(
      conversations.map(async (group) => {
        const participant = participantMap.get(group.id);
        const seller = participant?.sellerId ? sellerMap.get(participant.sellerId) : null;
        const lastMessage = lastMessageMap.get(group.id);
        // No counterpart is a real offline; a failed read is not, so it stays
        // undefined and the field is left out of the payload below.
        const isOnline = participant?.sellerId ? onlineMap.get(participant.sellerId) : false;
        // Row 384: undefined means the read failed, and it is left out for the
        // same reason - a list that says 0 unread is a claim nobody made.
        const unreadCount = await getUnseenCount("user", group.id);

        return {
          conversationId: group.id,
          seller: {
            id: seller?.id || null,
            name: seller?.shop?.name || "Unknown",
            ...(isOnline === undefined ? {} : { isOnline }),
            lastSeenAt: participant?.lastSeenAt ?? null,
            avatar: seller?.shop?.avatar?.url || "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756",
          },
          lastMessage: lastMessage?.content || "Say something to start a conversation",
          lastMessageAt: lastMessage?.createdAt || group.updatedAt,
          ...(unreadCount === undefined ? {} : { unreadCount }),
        };
      })
    );

    return res.status(200).json({ conversations: responseData });
  } catch (error) {
    return next(error);
  }
};

// get seller conv

export const getSellerConversations = async (req: any, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.seller.id;

    const conversations = await prisma.conversationGroup.findMany({
      where: { participantIds: { has: sellerId } },
      orderBy: { updatedAt: "desc" },
    });

    const conversationIds = conversations.map((c) => c.id);

    const [allParticipants, lastMessages] = await Promise.all([
      prisma.participant.findMany({
        where: { conversationId: { in: conversationIds }, userId: { not: null } },
      }),
      prisma.message.findMany({
        // A taken-back message is gone for both sides, so the list shows the
        // newest message that is still there instead of a line the seller
        // cannot open.
        where: { conversationId: { in: conversationIds }, AND: [unset("deletedAt")] },
        // Row 385: the same tiebreaker as the buyer's list above and as the
        // pager, so both inboxes name the same message when two were written in
        // the same millisecond.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        distinct: ["conversationId"],
      }),
    ]);

    const userIds = allParticipants.map((p) => p.userId).filter(Boolean) as string[];
    const users = await prisma.users.findMany({
      where: { id: { in: userIds } },
      include: { avatar: true },
    });

    const participantMap = new Map(allParticipants.map((p) => [p.conversationId, p]));
    const userMap = new Map(users.map((u) => [u.id, u]));
    const lastMessageMap = new Map(lastMessages.map((m) => [m.conversationId, m]));

    // Same as the buyer's list above: undefined survives the map, and the
    // payload below leaves the field out rather than publishing "offline".
    const onlineChecks = await Promise.all(
      allParticipants.map((p) => p.userId ? isIdentityOnline("user", p.userId) : Promise.resolve(false))
    );
    const onlineMap = new Map(allParticipants.map((p, i) => [p.userId, onlineChecks[i]]));

    const responseData = await Promise.all(
      conversations.map(async (group) => {
        const participant = participantMap.get(group.id);
        const user = participant?.userId ? userMap.get(participant.userId) : null;
        const lastMessage = lastMessageMap.get(group.id);
        const isOnline = participant?.userId ? onlineMap.get(participant.userId) : false;
        const unreadCount = await getUnseenCount("seller", group.id);

        return {
          conversationId: group.id,
          user: {
            id: user?.id || null,
            name: user?.name || "Unknown",
            ...(isOnline === undefined ? {} : { isOnline }),
            lastSeenAt: participant?.lastSeenAt ?? null,
            avatar: user?.avatar?.url || "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756",
          },
          lastMessage: lastMessage?.content || "Say something to start a conversation",
          lastMessageAt: lastMessage?.createdAt || group.updatedAt,
          ...(unreadCount === undefined ? {} : { unreadCount }),
        };
      })
    );

    return res.status(200).json({ conversations: responseData });
  } catch (error) {
    return next(error);
  }
};

//fetch user messages
export const fetchMessages = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== "user" || !req.user?.id) {
      return next(new ForbiddenError("Only customers can read these messages."));
    }
    const userId = req.user.id;
    const conversationId = pathParam(req, "conversationId");

    if (!/^[0-9a-fA-F]{24}$/.test(conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversationId format" });
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const pageSize = 10;

    if (!conversationId) {
      return next(new ValidationError("Conversation ID is required"));
    }

    const conversation = await prisma.conversationGroup.findUnique({
      where: { id: conversationId },
    });

    if (!conversation) {
      return next(new NotFoundError("Conversation not found"));
    }

    const hasAccess = conversation.participantIds.includes(userId);
    if (!hasAccess) {
      return next(new AuthError("Access denied to this conversation"));
    }

    const sellerParticipant = await prisma.participant.findFirst({
      where: {
        conversationId,
        sellerId: { not: null },
      },
    });

    let seller = null;
    let isOnline: boolean | undefined = false;

    if (sellerParticipant?.sellerId) {
      seller = await prisma.sellers.findUnique({
        where: { id: sellerParticipant.sellerId },
        include: {
          shop: {
            include: {
              avatar: true,
            },
          },
        },
      });

      isOnline = await isIdentityOnline("seller", sellerParticipant.sellerId);
    }
    // Keyset when the client sends the cursor of the last row it has, offset only
    // as a fallback for a client that still pages by number. The cursor clause
    // goes inside AND, beside unset("deletedAt"), because unset is itself an OR
    // and a top-level OR would collide with it.
    const cursor = decodeMessageCursor(req.query.cursor);
    const olderThanCursor = cursor
      ? {
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        }
      : null;

    const messages = await prisma.message.findMany({
      where: {
        conversationId,
        AND: [unset("deletedAt"), ...(olderThanCursor ? [olderThanCursor] : [])],
      },
      // id breaks the tie: two rows written in the same millisecond have no
      // order of their own, so without it the two queries can disagree about
      // which side of the boundary a row is on.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...(cursor ? {} : { skip: (page - 1) * pageSize }),
      take: pageSize + 1,
    });

    const hasMore = messages.length > pageSize;
    if (hasMore) messages.pop();

    // The last row the reader now has, for the next request to start after.
    const nextCursor =
      hasMore && messages.length > 0 ? encodeMessageCursor(messages[messages.length - 1]) : null;

    // No badge clear here. Loading a page of history used to delete the whole
    // unseen set, so scrolling back through a thread marked the newest message
    // read without it ever being on screen. The client now names the messages
    // it rendered and the socket removes exactly those.

    return res.status(200).json({
      messages,
      seller: {
        id: seller?.id || null,
        name: seller?.shop?.name || "Unknown",
        avatar: seller?.shop?.avatar?.url || "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756",
        ...(isOnline === undefined ? {} : { isOnline }),
        lastSeenAt: sellerParticipant?.lastSeenAt ?? null,
      },
      currentPage: page,
      hasMore,
      // Opaque to the client: it sends it back, it does not build one.
      nextCursor,
    });
  } catch (error) {
    return next(error);
  }
};

//fetch seller messages
export const fetchSellerMessages = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller.id;
    const conversationId = pathParam(req, "conversationId");

    if (!/^[0-9a-fA-F]{24}$/.test(conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversationId format" });
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const pageSize = 10;

    if (!conversationId) {
      return next(new ValidationError("Conversation ID is required"));
    }

    const conversation = await prisma.conversationGroup.findUnique({
      where: { id: conversationId },
    });

    if (!conversation) {
      return next(new NotFoundError("Conversation not found"));
    }

    if (!conversation.participantIds.includes(sellerId)) {
      return next(new AuthError("Access denied to this conversation"));
    }

    const userParticipant = await prisma.participant.findFirst({
      where: {
        conversationId,
        userId: { not: null },
      },
    });

    let user = null;
    let isOnline: boolean | undefined = false;
    if (userParticipant?.userId) {
      user = await prisma.users.findUnique({
        where: { id: userParticipant.userId },
        include: {
          avatar: true,
        },
      });

      isOnline = await isIdentityOnline("user", userParticipant.userId);
    }
    const messages = await prisma.message.findMany({
      where: { conversationId, AND: [unset("deletedAt")] },
      // The same orderBy as the buyer read, tiebreaker included. The seller's
      // offset paging is otherwise untouched: making it keyset means its client
      // sending a cursor, which is its own change and its own row.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize + 1,
    });

    const hasMore = messages.length > pageSize;
    if (hasMore) messages.pop();

    // Same as the buyer side: the page is not the badge. What the seller
    // actually rendered clears, and the socket is told which messages those are.

    return res.status(200).json({
      messages,
      user: {
        id: user?.id || null,
        name: user?.name || "Unknown",
        avatar: user?.avatar?.url || "https://ik.imagekit.io/w7lwh7wre/profile.webp?updatedAt=1754240423756",
        ...(isOnline === undefined ? {} : { isOnline }),
        lastSeenAt: userParticipant?.lastSeenAt ?? null,
      },
      currentPage: page,
      hasMore,
    });
  } catch (error) {
    return next(error);
  }
};

// Take a message back. Only the sender can do it, and it disappears from both
// sides of the conversation: the buyer and the seller each stop seeing it. The
// row stays in the database with deletedAt and deletedBy set, so an admin
// reviewing a dispute can still read what was said.
export const deleteMessage = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const messageId = pathParam(req, "messageId");

    if (!/^[0-9a-fA-F]{24}$/.test(messageId || "")) {
      return next(new ValidationError("Invalid message id."));
    }

    // The identity that may take a message back is the one the request is
    // acting as, and it has to be the one the row says sent it.
    //
    // The guard here used to collect every identity the request carried -
    // [req.user?.id, req.seller?.id] - and ask whether that set contained the
    // sender. That answers a different question: whether the browser holds the
    // sender's account, not whether this request is the sender. isAuthenticated
    // loads the seller cookie and the user cookie together on purpose, so a
    // device holding both sessions let one account's request take back the
    // other account's message - a seller-role request on a message the buyer
    // sent, because the buyer's cookie rode along. Measured, not read: that
    // request returned 200 and performed the update.
    //
    // So the acting role picks the identity, and the row's senderType has to
    // agree with it. An unknown senderType is refused rather than falling
    // through to a match, and a co-cookie never stands in for the identity the
    // request is not acting as.
    const actingRole =
      req.role === "user" ? "user" : req.role === "seller" ? "seller" : null;
    const callerId =
      actingRole === "user" ? req.user?.id : actingRole === "seller" ? req.seller?.id : null;
    if (!actingRole || !callerId) {
      return next(new AuthError("Unauthorized."));
    }

    const message = await prisma.message.findUnique({ where: { id: messageId } });
    if (!message) {
      return next(new NotFoundError("Message not found."));
    }
    if (message.senderType !== actingRole || message.senderId !== callerId) {
      return next(new ForbiddenError("You can only delete your own messages."));
    }
    if (message.deletedAt) {
      // Already gone: answer the same way so a retry is not an error.
      return res.status(200).json({ success: true });
    }

    await prisma.message.update({
      where: { id: messageId },
      // The sender as the row records it. This needs no new source: the guard
      // above now requires the caller and the row's sender to be the same
      // identity, so deletedBy is that identity by construction.
      data: { deletedAt: new Date(), deletedBy: message.senderId },
    });

    // The badge counted this message when it was sent, and a deleted message
    // never appears in a rendered page - every read filters deletedAt - so no
    // client can ever name its key. Left alone the member outlives the message:
    // the thread opens empty and still says one, and every later message in the
    // conversation refreshes the TTL that keeps it. The key is the one the write
    // path built, and clearing both receivers is a no-op for whichever side
    // never had it.
    const deletedKey = unseenMessageKey(
      message.senderType,
      message.senderId,
      new Date(message.createdAt).toISOString(),
    );
    await clearSeenMessages("user", message.conversationId, [deletedKey]);
    await clearSeenMessages("seller", message.conversationId, [deletedKey]);

    // Tell any open thread to drop it now. Best effort: the database is
    // already right, and a failed push only means the message stays on screen
    // until the next load.
    try {
      const conversation = await prisma.conversationGroup.findUnique({
        where: { id: message.conversationId },
        select: { participantIds: true },
      });
      if (conversation) {
        // Row 382: awaited, because the frame now goes out over the bus and a
        // rejected publish would otherwise become an unhandled rejection.
        await pushToParticipants(conversation.participantIds, {
          type: "MESSAGE_DELETED",
          payload: { conversationId: message.conversationId, messageId },
        });
      }
    } catch (pushError) {
      console.error("Could not push the message deletion to open chats:", pushError);
    }

    return res.status(200).json({ success: true });
  } catch (error) {
    return next(error);
  }
};

import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import { ValidationError } from "@packages/error-handler";
import { escapeRegex } from "@packages/libs/validation/escape-regex";
import { auditAdminAction } from "../../utils/admin-audit";
import { pathParam } from "@packages/middleware/params";

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;

// Every customer-seller conversation on the platform, newest activity first.
// Admin only (route guard). Optional `q` matches a customer name or email, or a
// shop name.
export const getAdminChats = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string) || 20));
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
    // Prisma on Mongo turns `contains` into a raw regex: escape the text.
    const safeQ = escapeRegex(q);

    let where: Record<string, any> = {};
    if (q) {
      const [users, shops] = await Promise.all([
        prisma.users.findMany({
          where: {
            OR: [
              { name: { contains: safeQ, mode: "insensitive" } },
              { email: { contains: safeQ, mode: "insensitive" } },
            ],
          },
          select: { id: true },
          take: 200,
        }),
        prisma.shops.findMany({
          where: { name: { contains: safeQ, mode: "insensitive" } },
          select: { sellerId: true },
          take: 200,
        }),
      ]);
      const userIds = users.map((u) => u.id);
      const sellerIds = shops.map((s) => s.sellerId).filter(Boolean) as string[];
      const matches = await prisma.participant.findMany({
        where: { OR: [{ userId: { in: userIds } }, { sellerId: { in: sellerIds } }] },
        select: { conversationId: true },
      });
      where = { id: { in: [...new Set(matches.map((m) => m.conversationId))] } };
    }

    const [conversations, total] = await Promise.all([
      prisma.conversationGroup.findMany({
        where,
        orderBy: { updatedAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.conversationGroup.count({ where }),
    ]);
    const ids = conversations.map((c) => c.id);

    const [participants, lastMessages, counts] = await Promise.all([
      prisma.participant.findMany({ where: { conversationId: { in: ids } } }),
      // One small query per conversation. `distinct` is not done by the
      // database on Mongo, it would load every message into Node.
      Promise.all(
        ids.map((id) =>
          prisma.message.findFirst({ where: { conversationId: id }, orderBy: { createdAt: "desc" } }),
        ),
      ),
      Promise.all(
        ids.map((id) => prisma.message.count({ where: { conversationId: id } })),
      ),
    ]);
    const userIds = participants.map((p) => p.userId).filter(Boolean) as string[];
    const sellerIds = participants.map((p) => p.sellerId).filter(Boolean) as string[];
    const [users, sellers] = await Promise.all([
      prisma.users.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }),
      prisma.sellers.findMany({
        where: { id: { in: sellerIds } },
        select: { id: true, name: true, shop: { select: { id: true, name: true } } },
      }),
    ]);
    const userMap = new Map(users.map((u) => [u.id, u]));
    const sellerMap = new Map(sellers.map((s) => [s.id, s]));
    const lastMap = new Map(
      lastMessages.filter((m): m is NonNullable<typeof m> => Boolean(m)).map((m) => [m.conversationId, m]),
    );

    const chats = conversations.map((group, index) => {
      const mine = participants.filter((p) => p.conversationId === group.id);
      const customer = userMap.get(mine.find((p) => p.userId)?.userId ?? "");
      const seller = sellerMap.get(mine.find((p) => p.sellerId)?.sellerId ?? "");
      const last = lastMap.get(group.id);
      return {
        conversationId: group.id,
        customer: customer ? { id: customer.id, name: customer.name, email: customer.email } : null,
        seller: seller ? { id: seller.id, name: seller.name, shopName: seller.shop?.name ?? null } : null,
        messageCount: counts[index],
        lastMessage: last
          ? { content: last.deletedAt ? null : last.content, deleted: Boolean(last.deletedAt), senderType: last.senderType, createdAt: last.createdAt }
          : null,
        updatedAt: group.updatedAt,
      };
    });

    return res.status(200).json({
      success: true,
      chats,
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    return next(error);
  }
};

// One conversation's messages, oldest first, including messages the sender took
// back (marked deleted, with who deleted them). Reading a conversation is itself
// recorded as an admin action.
export const getAdminChatMessages = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const conversationId = pathParam(req, "conversationId");
    if (!OBJECT_ID.test(conversationId)) {
      return next(new ValidationError("Invalid conversation id"));
    }
    const conversation = await prisma.conversationGroup.findUnique({ where: { id: conversationId } });
    if (!conversation) {
      return res.status(404).json({ success: false, message: "Conversation not found" });
    }
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 100));
    const [messages, total] = await Promise.all([
      prisma.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: "asc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.message.count({ where: { conversationId } }),
    ]);
    await auditAdminAction(req, "chat.view", { type: "chat", id: conversationId }, { page });
    return res.status(200).json({
      success: true,
      messages: messages.map((m) => ({
        id: m.id,
        senderId: m.senderId,
        senderType: m.senderType,
        content: m.content,
        attachments: m.attachments,
        createdAt: m.createdAt,
        deleted: Boolean(m.deletedAt),
        deletedAt: m.deletedAt ?? null,
      })),
      pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    return next(error);
  }
};

// The admin read for what the chat guard refused.
//
// Read-only on purpose: v1 blocks, explains and records. There is no strike, no shadow-ban and no
// appeal in this surface, because the research's rule is that a filter should never punish on a
// block - a false positive on a paying customer is the expensive kind of mistake.
import type { Request, Response, NextFunction } from "express";
import prisma from "@packages/libs/prisma";

const LAYERS = new Set(["contact", "payload", "abuse"]);

/**
 * Blocked messages, newest first, filterable by layer and sender.
 *
 * The raw text is returned because reviewing a false positive needs the sentence that was refused.
 * This is an admin route behind the same identity checks as the chats list, and it is the only
 * place in the tree that reads the collection.
 */
export const getModerationBlocks = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20) || 20));
    const layer = typeof req.query.layer === "string" ? req.query.layer : "";
    const senderId = typeof req.query.senderId === "string" ? req.query.senderId : "";

    if (layer && !LAYERS.has(layer)) {
      res.status(400).json({
        success: false,
        message: `layer has to be one of ${[...LAYERS].join(", ")}`,
      });
      return;
    }

    const where: Record<string, unknown> = {};
    if (layer) where.layer = layer;
    if (senderId) where.senderId = senderId;

    const [rows, total] = await Promise.all([
      prisma.chat_moderation_blocks.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.chat_moderation_blocks.count({ where }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        blocks: rows,
        pagination: {
          currentPage: page,
          totalPages: Math.max(1, Math.ceil(total / limit)),
          totalItems: total,
          itemsPerPage: limit,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

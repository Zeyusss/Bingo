// What the chat guard refused, kept where an admin can read it and where it cannot leak.
//
// A refused message is not a message row. It never entered a conversation, so it must not appear in
// one: every reader in this tree builds its own where clause over the message collection, and a new
// status value would be one forgotten filter away from putting a blocked message in somebody's
// inbox. This collection has no reader in any chat path at all.
//
// Retention is 90 days from the write, computed here rather than by a sweep: a retention that only
// starts counting when a broken sweep is fixed is not a retention.
import prisma from "@packages/libs/prisma";
import type { GuardVerdict } from "@packages/chat-guard";

export const MODERATION_RETENTION_DAYS = 90;

export const blockExpiry = (at: Date): Date =>
  new Date(at.getTime() + MODERATION_RETENTION_DAYS * 24 * 60 * 60 * 1000);

export type ModerationBlockInput = {
  conversationId?: string | null;
  senderId?: string | null;
  senderType?: string | null;
  clientMessageId?: string | null;
  rawContent: string;
  normalisedContent?: string | null;
  verdict: Extract<GuardVerdict, { allowed: false }>;
};

/**
 * Record one refusal. A failure here does not fail the send: the message is already refused, and
 * turning a storage problem into an error the sender sees would be a worse lie than a missing row.
 * It is logged loudly instead, because a filter whose evidence is silently not being written is a
 * filter nobody can review.
 */
export const writeModerationBlock = async (
  input: ModerationBlockInput,
  at: Date = new Date(),
): Promise<{ written: boolean }> => {
  try {
    await prisma.chat_moderation_blocks.create({
      data: {
        conversationId: input.conversationId ?? null,
        senderId: input.senderId ?? null,
        senderType: input.senderType ?? null,
        clientMessageId: input.clientMessageId ?? null,
        rawContent: input.rawContent.slice(0, 4000),
        normalisedContent: input.normalisedContent ?? null,
        layer: input.verdict.layer,
        ruleId: input.verdict.ruleId,
        rulesetVersion: input.verdict.rulesetVersion,
        matchedSpan: input.verdict.matchedSpan.slice(0, 200),
        createdAt: at,
        expiresAt: blockExpiry(at),
      },
    });
    return { written: true };
  } catch (error) {
    console.error("chat guard: a refusal could not be recorded for review", error);
    return { written: false };
  }
};

// The seller's answer to a help request, written into the buyer and seller's
// own conversation.
//
// Zeyad's decision: no separate case thread and no third surface. The answer is
// a line in the chat they already have, visible to both sides, because it is
// their shared conversation. Declining writes its own line - silence is not an
// answer - and any answer stamps sellerFirstReplyAt, which is what the case
// windows read.
//
// The line is one string that both sides read, so it is written in the third
// person. "You agreed" would be wrong on one side of the same row.
import { HELP_TYPE_LABELS } from "./help-request-notify";
import { findOrCreatePairConversation } from "@packages/utils/pair-conversation";

/** The senderType of a line the platform wrote. No client may send it. */
export const SYSTEM_SENDER_TYPE = "system";

/**
 * The senderId of a line the platform wrote.
 *
 * senderId is a required ObjectId, so a system line needs one; it must not be a
 * person's. Filling it with the seller's id made the row read as the seller
 * having said it in their own words, and the inbox would have put a seller's name
 * on a sentence the platform wrote. Twenty-four zeros is a valid ObjectId and
 * nobody's id; who answered is recorded where it belongs, in the stamp on the
 * help request and in the log line.
 */
export const SYSTEM_SENDER_ID = "000000000000000000000000";

export type HelpAnswer = "accept" | "decline";

export const HELP_ANSWERS: readonly HelpAnswer[] = ["accept", "decline"];

export const isHelpAnswer = (value: unknown): value is HelpAnswer =>
  typeof value === "string" && (HELP_ANSWERS as readonly string[]).includes(value);

/** How an order reads in a sentence: the same six characters the buyer's pages show. */
export const orderRef = (orderId: string): string =>
  `#${String(orderId).slice(-6).toUpperCase()}`;

export const helpAnswerLine = (input: {
  orderId: string;
  type: string;
  answer: HelpAnswer;
}): string => {
  const problem = HELP_TYPE_LABELS[input.type] ?? "a problem was reported";
  return input.answer === "accept"
    ? `The seller agreed to help with the problem reported on order ${orderRef(input.orderId)} (${problem}).`
    : `The seller declined to help with the problem reported on order ${orderRef(input.orderId)} (${problem}).`;
};

export const helpAnswerNotification = (input: {
  orderId: string;
  type: string;
  answer: HelpAnswer;
  conversationId: string;
}): { title: string; message: string; redirect_link: string } => ({
  title:
    input.answer === "accept"
      ? "The seller answered your help request"
      : "The seller declined your help request",
  message: `${helpAnswerLine(input)} Open the chat to reply.`,
  // A deep link into the conversation the line was written in, not to the order:
  // the answer is in the chat, and that is where a reply goes.
  redirect_link: `/inbox?conversationId=${input.conversationId}`,
});

/**
 * Write the answer: one system line in the pair's conversation, the stamp that
 * says the seller answered, and the buyer's notice. The stamp is taken by the
 * caller first (a claim only one answer can win), so this runs only for the
 * request whose claim succeeded.
 */
export async function recordHelpAnswer(
  client: any,
  input: {
    helpRequest: { id: string; orderId: string; userId: string; type: string };
    sellerId: string;
    answer: HelpAnswer;
    now?: Date;
  },
): Promise<{ conversationId: string; messageId: string }> {
  const now = input.now ?? new Date();
  const { conversation } = await findOrCreatePairConversation(client, {
    userId: input.helpRequest.userId,
    sellerId: input.sellerId,
  });

  const content = helpAnswerLine({
    orderId: input.helpRequest.orderId,
    type: input.helpRequest.type,
    answer: input.answer,
  });

  // Both writes or neither. Apart, a line that landed with no notice left the
  // buyer reading an answer the seller's retry would write again, and a notice
  // that landed with no line told the buyer to open a chat with nothing in it.
  const message = await client.$transaction(async (tx: any) => {
    const written = await tx.message.create({
      data: {
        conversationId: conversation.id,
        // Nobody's id: a system line attributed to the seller reads to the buyer
        // as the seller having said it. Who answered is the stamp on the request.
        senderId: SYSTEM_SENDER_ID,
        senderType: SYSTEM_SENDER_TYPE,
        kind: "system",
        content,
        createdAt: now,
      },
    });

    await tx.notifications.create({
      data: {
        ...helpAnswerNotification({
          orderId: input.helpRequest.orderId,
          type: input.helpRequest.type,
          answer: input.answer,
          conversationId: conversation.id,
        }),
        creatorId: input.sellerId,
        receiverId: input.helpRequest.userId,
      },
    });

    return written;
  });

  return { conversationId: conversation.id, messageId: message?.id ?? "" };
}

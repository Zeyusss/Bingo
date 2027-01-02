// The line a help request writes into the buyer and seller's own conversation.
//
// The seller's inbox was empty while a help request waited on them. The only writer of a
// chat line outside the two people typing was the seller's own answer, so the ask - the
// thing the answer is about - existed everywhere except the place the answer is read. The
// live read found it at 6674a68e: "No conversations yet" under a request that had been
// waiting for hours.
//
// One thread, not two. A conversation here is per pair (conversationGroup has no order
// field; packages/utils/pair-conversation.ts says so at the top), so "the order's
// conversation" is the buyer and that shop's seller's conversation, and this line lands in
// the same history the answer lands in. A second thread would be a second place to miss.
//
// Two rows, because the row says two things. The buyer's own words are their message, with
// their sender and nothing added; the classification is a label on the ask, in a system row
// of its own. The answer line reduces a request to "(it arrived damaged)", which is enough
// to decide a case and not enough to understand one.
//
// A system line is a message row with kind "system" and the zero ObjectId as its sender
// (help-request-answer.ts), which both inboxes already draw as the platform's sentence
// rather than as a person's bubble. Nothing here writes a notification: that is the notice
// path's job, and it is a separate fact.
import { ChatBlockedError, screenMessage } from "@packages/chat-guard";
import { incrementUnseenCount, unseenMessageKey } from "@packages/libs/redis/message.redis";
import { publishChatLive } from "@packages/libs/redis/chat-live-bus";
import { findOrCreatePairConversation } from "@packages/utils/pair-conversation";
import { HELP_TYPE_LABELS } from "./help-request-notify";
import { SYSTEM_SENDER_ID, SYSTEM_SENDER_TYPE } from "./help-request-answer";
import { orderReferenceOf } from "@packages/utils/order-number";

/** The problem in the words the rest of the service uses for it, as a label and not a sentence. */
const problemOf = (type: string): string => HELP_TYPE_LABELS[type] ?? "a problem was reported";

/**
 * The shop's seller, or null when the shop genuinely has no seller row.
 *
 * Deliberately not catching: a lookup that threw is a failure of the database, not a fact
 * about the shop. A caller that turned it into null would tell a seller something false
 * about their own account - "this order has no seller to talk to" - and drop the message
 * they had just typed behind a refusal that blames their shop.
 */
export const sellerIdForShop = async (client: any, shopId: string): Promise<string | null> => {
  const shop = await client.shops.findUnique({
    where: { id: shopId },
    select: { sellerId: true },
  });
  return shop?.sellerId ? String(shop.sellerId) : null;
};

/**
 * The pair's conversation and the seller it belongs to, or null when the shop has no seller
 * row. A throw means the lookup itself failed and is the caller's to classify.
 *
 * The lookup creates the conversation when the pair has none, so it runs outside a caller's
 * transaction. That is what makes a help request open the thread: a pair that has never
 * chatted gets a conversation with no messages but this line, which is exactly what the
 * seller needs to see in order to answer.
 */
export const pairConversationForStrict = async (
  client: any,
  input: { userId: string; shopId: string },
): Promise<{ conversation: { id: string }; sellerId: string } | null> => {
  const sellerId = await sellerIdForShop(client, input.shopId);
  if (!sellerId) return null;
  const { conversation } = await findOrCreatePairConversation(client, {
    userId: String(input.userId),
    sellerId,
  });
  return { conversation, sellerId };
};

/**
 * The label that sits beside the buyer's own words, never in place of them.
 *
 * No person and no instruction: one reader is the buyer, who is already looking at the
 * order, and the other is the seller, who is being handed a thread. "The buyer asked..." is
 * third person about the person reading it, and "Open the order to reply" is an instruction
 * the row does not need.
 */
export const helpRequestLabel = (input: {
  orderId: string;
  type: string;
  /** The order's short number, when the caller has the row. */
  orderNumber?: string | null;
}): string =>
  `A help request was made on order ${orderReferenceOf({ id: input.orderId, orderNumber: input.orderNumber })} (${problemOf(input.type)}).`;

/**
 * The buyer's own words, as their own row: their sender, their message, nothing added.
 *
 * A quote inside a system sentence cannot be right in the thread they are reading - it is
 * somebody else's voice reporting what they said - and the seller needs a bubble they can
 * answer, not a line about one. Nothing is truncated: a cap would have to refuse the
 * request rather than cut a person's sentence.
 */
export const writeBuyerAsk = async (
  client: any,
  input: { conversationId: string; buyerId: string; content: string; now: Date },
): Promise<{ id: string }> => {
  // The same guard the socket runs, at the third door. This path writes a message row from an order
  // flow and never touches the socket, so without this a phone number pasted into a help request
  // would be stored as a message like any other.
  //
  // The system lines below are exempt on purpose: they are the platform speaking, and a sentence
  // about an order number is not a person trying to leave the platform.
  const verdict = screenMessage(String(input.content ?? ""));
  if (!verdict.allowed) throw new ChatBlockedError(verdict);

  return client.message.create({
    data: {
      conversationId: input.conversationId,
      senderId: String(input.buyerId),
      senderType: "user",
      kind: "message",
      content: String(input.content ?? ""),
      createdAt: input.now,
    },
  });
};

/** One system line. */
export const writeSystemLine = async (
  client: any,
  input: { conversationId: string; content: string; now: Date },
): Promise<{ id: string }> =>
  client.message.create({
    data: {
      conversationId: input.conversationId,
      senderId: SYSTEM_SENDER_ID,
      senderType: SYSTEM_SENDER_TYPE,
      kind: "system",
      content: input.content,
      createdAt: input.now,
    },
  });

/**
 * Tell the seller, live, that the ask landed.
 *
 * After the writes, never inside them: a publish that fails must not undo a request the
 * buyer has already made. Best effort throughout - the rows are stored, so a failure here
 * costs a live update and nothing else.
 *
 * The buyer is not told about their own words. The unseen key is built from the zero sender
 * and the row's timestamp, so both sides would compute the same member, and an unread entry
 * for a message you just wrote is a badge that never clears by reading the thread it points
 * at.
 */
export const announceAsk = async (input: {
  userId: string;
  sellerId: string;
  conversationId: string;
  messageId: string;
  content: string;
  createdAt: Date;
}): Promise<void> => {
  const createdAt = input.createdAt.toISOString();
  const key = unseenMessageKey(SYSTEM_SENDER_TYPE, SYSTEM_SENDER_ID, createdAt);

  try {
    await incrementUnseenCount("seller", input.conversationId, key);
  } catch (error) {
    console.error(`Ask ${input.messageId}: the seller's badge was not counted:`, error);
  }

  try {
    await publishChatLive(
      [`user_${input.userId}`, `seller_${input.sellerId}`],
      JSON.stringify({
        type: "NEW_MESSAGE",
        payload: {
          id: input.messageId,
          conversationId: input.conversationId,
          senderId: SYSTEM_SENDER_ID,
          senderType: SYSTEM_SENDER_TYPE,
          kind: "system",
          content: input.content,
          createdAt,
        },
      }),
    );
  } catch (error) {
    console.error(`Ask ${input.messageId}: the live frame was not published:`, error);
  }
};

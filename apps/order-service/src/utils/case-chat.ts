// The lines this service writes into the buyer and seller's own conversation.
//
// Zeyad's decision, and the reason it is the shape it is: eBay posts a system line
// into the buyer-seller thread when a case is opened, and Etsy and Amazon route both
// parties to a case page. A marketplace where the seller decides blind - one line
// and two buttons, no way to ask a question - produces sellers refusing cases they
// could have solved, and that is a seller-quality problem the code caused. So the
// thread comes first and the case exists for when the conversation fails.
//
// One thread, not two. A conversation here is per pair (conversationGroup has no
// order field; packages/utils/pair-conversation.ts says so at the top), so "the
// order's conversation" is the buyer and that shop's seller's conversation, and the
// help request's line, the seller's replies and every case line land in the same
// history a person will scroll. A second thread would be a second place to miss.
//
// A system line is a message row with kind "system" and the zero ObjectId as its
// sender (help-request-answer.ts), which both inboxes already draw as the
// platform's sentence rather than as a person's bubble. Nothing here writes a
// notification: that is its own lane.
import { incrementUnseenCount, unseenMessageKey } from "@packages/libs/redis/message.redis";
import { publishChatLive } from "@packages/libs/redis/chat-live-bus";
import { findOrCreatePairConversation } from "@packages/utils/pair-conversation";
import { formatEgp } from "@packages/utils/currency";
import { HELP_TYPE_LABELS } from "./help-request-notify";
import { orderRef, SYSTEM_SENDER_ID, SYSTEM_SENDER_TYPE } from "./help-request-answer";

/** The problem in the words the rest of the service uses for it, as a label and not a sentence. */
const problemOf = (type: string): string => HELP_TYPE_LABELS[type] ?? "a problem was reported";

/**
 * The pair's conversation and the seller it belongs to, or null when the shop has
 * no seller row.
 *
 * The lookup creates the conversation when the pair has none, so it runs outside a
 * caller's transaction, the way the answer path already does it (cases.ts). That is
 * what makes a help request open the thread: the seller's inbox is empty until a
 * conversation exists, and before this the only writer was the seller's own answer.
 * A pair that has never chatted gets a conversation with no messages but this line,
 * which is exactly what the seller needs to see to answer.
 */
/**
 * The shop's seller, or null when the shop genuinely has no seller row.
 *
 * Deliberately not catching: a lookup that threw is a failure of the database, not a
 * fact about the shop. A caller that turned it into null would tell a seller something
 * false about their own account - "this order has no seller to talk to" - and drop the
 * message they had just typed behind a refusal that blames their shop.
 */
export const sellerIdForShop = async (client: any, shopId: string): Promise<string | null> => {
  const shop = await client.shops.findUnique({
    where: { id: shopId },
    select: { sellerId: true },
  });
  return shop?.sellerId ? String(shop.sellerId) : null;
};

/**
 * The pair's conversation and the seller it belongs to, or null when the shop has no
 * seller row. A throw means the lookup itself failed and is the caller's to classify.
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
 * The same lookup for the paths where a thread is an announcement rather than the
 * thing being asked for: a decision, an open or an answer must not be refused because
 * the chat lookup threw, so those callers get null and log the missing line instead.
 */
export const pairConversationFor = async (
  client: any,
  input: { userId: string; shopId: string },
): Promise<{ conversation: { id: string }; sellerId: string } | null> => {
  try {
    return await pairConversationForStrict(client, input);
  } catch (error: any) {
    console.error(
      `The pair conversation for buyer ${input.userId} and shop ${input.shopId} could not be resolved, so no line was written:`,
      error?.message || error,
    );
    return null;
  }
};

/**
 * The buyer asked for help: their own words, with the reason as a label.
 *
 * The classification is a label and never a replacement. The answer line reduces a
 * request to "(it arrived damaged)", which is enough to decide a case and not enough
 * to understand one; the ask is the message, so the buyer's text goes in whole and
 * is not truncated. A cap would have to refuse the request rather than cut a
 * person's sentence, and there is nothing here that needs one.
 */
/**
 * The label that sits beside the buyer's own words, never in place of them.
 *
 * No person and no instruction: one of the two readers is the buyer, who is already
 * looking at the order, and the other is the seller, who is being handed a thread.
 * "The buyer asked..." is third person about the person reading it, and "Open the
 * order to reply" is an instruction the row does not need.
 */
export const helpRequestLabel = (input: { orderId: string; type: string }): string =>
  `A help request was made on order ${orderRef(input.orderId)} (${problemOf(input.type)}).`;

/**
 * The buyer's own words, as their own row: their sender, their message, nothing added.
 *
 * A quote in a system sentence cannot be right in the thread they are reading - it is
 * somebody else's voice reporting what they said - and the seller needs a bubble they
 * can answer, not a line about one.
 */
export const writeBuyerAsk = async (
  client: any,
  input: { conversationId: string; buyerId: string; content: string; now: Date },
): Promise<{ id: string }> =>
  client.message.create({
    data: {
      conversationId: input.conversationId,
      senderId: String(input.buyerId),
      senderType: "user",
      kind: "message",
      content: String(input.content ?? ""),
      createdAt: input.now,
    },
  });

/** The case opened, and the seller's clock is running from this moment. */
export const caseOpenedLine = (input: { orderId: string; type: string }): string =>
  `A case was opened on order ${orderRef(input.orderId)} (${problemOf(input.type)}). ` +
  `The seller has 48 hours to answer. Open the order to see the case.`;

/** An admin asked the seller for something, which is a new clock rather than a new case. */
export const caseAwaitingSellerLine = (input: { orderId: string }): string =>
  `An admin asked the seller for more on the case on order ${orderRef(input.orderId)}, ` +
  `and the seller has 48 hours to answer.`;

/** The seller answered, so the case is with a person again. */
export const caseAnsweredLine = (input: { orderId: string }): string =>
  `The seller answered the case on order ${orderRef(input.orderId)}. An admin is reviewing it.`;

/** An admin reopened a decided case on new facts. */
export const caseReopenedLine = (input: { orderId: string }): string =>
  `The case on order ${orderRef(input.orderId)} was reopened for review.`;

export type CaseDecisionOutcome = "full_refund" | "partial_refund" | "no_refund" | "replacement";

/**
 * The decision, and the money only to the depth the provider supports.
 *
 * The case row keeps decisionOutcome and refundStatus apart on purpose
 * (prisma/schema.prisma: the provider's answer is "kept apart from the decision: a
 * case can be decided and the refund still outstanding, and saying 'refunded'
 * before the provider answered would be a claim the money has not earned"). So the
 * outcome is always stated, and the refund is described as issued only when the
 * caller's own money test says it moved; otherwise the line says it is still being
 * processed. `refundIssued` is passed in rather than recomputed here, because the
 * test for it lives beside the ledger writes (moneyMovedByRefundStatus) and a second
 * copy would be a second opinion about the same money.
 */
export const caseDecidedLine = (input: {
  orderId: string;
  outcome: CaseDecisionOutcome | string;
  amountMinor?: number | null;
  refundIssued: boolean;
}): string => {
  const ref = orderRef(input.orderId);
  const amount = formatEgp(Number(input.amountMinor ?? 0) / 100);
  if (input.outcome === "full_refund") {
    return input.refundIssued
      ? `A decision was made on order ${ref}: the buyer is refunded in full (${amount}). The refund has been issued.`
      : `A decision was made on order ${ref}: the buyer is refunded in full (${amount}). The refund is still being processed by the payment provider.`;
  }
  if (input.outcome === "partial_refund") {
    return input.refundIssued
      ? `A decision was made on order ${ref}: a partial refund of ${amount}. The refund has been issued.`
      : `A decision was made on order ${ref}: a partial refund of ${amount}. The refund is still being processed by the payment provider.`;
  }
  if (input.outcome === "no_refund") {
    return `A decision was made on order ${ref}: no refund is owed, and the money held for this order is released to the seller.`;
  }
  if (input.outcome === "replacement") {
    return `A decision was made on order ${ref}: a replacement is agreed.`;
  }
  // An outcome this file does not know is still a decision, and the thread must not
  // say nothing happened. The admin's own record carries the detail.
  return `A decision was made on order ${ref}. Open the order to see it.`;
};

/** One system line, inside the caller's transaction. */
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
 * Tell both sides, live, that a system line landed.
 *
 * After the commit, never inside it: a publish that fails must not roll back the
 * state change it describes. Best effort throughout - the row is already stored, so
 * a failure here costs a live update and nothing else.
 *
 * Both sides get the badge, because a system line has no sender to exclude: the
 * unseen key is built from the zero sender and the row's own timestamp, so the two
 * sides compute the same member in their own per-conversation set.
 */
export const announceSystemLine = async (input: {
  userId: string;
  sellerId: string;
  conversationId: string;
  messageId: string;
  content: string;
  createdAt: Date;
  /**
   * Who caused the line, when one side did. That side is not told about its own
   * message: a buyer who asked for help has already read what they wrote, and an
   * unread entry for their own words is a badge that never clears by reading the
   * thread it points at. A case line names nobody and both sides hear it.
   */
  author?: "user" | "seller" | null;
}): Promise<void> => {
  const createdAt = input.createdAt.toISOString();
  const key = unseenMessageKey(SYSTEM_SENDER_TYPE, SYSTEM_SENDER_ID, createdAt);

  for (const side of ["user", "seller"] as const) {
    if (input.author === side) continue;
    try {
      await incrementUnseenCount(side, input.conversationId, key);
    } catch (error) {
      console.error(`Case line ${input.messageId}: the ${side}'s badge was not counted:`, error);
    }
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
    console.error(`Case line ${input.messageId}: the live frame was not published:`, error);
  }
};

/**
 * A message the seller typed, written into the pair's conversation.
 *
 * This is conversation and not a decision, which is the whole point of the two
 * paths existing separately: it writes no stamp on the help request, moves no case
 * and hands nothing back. A seller asking "can you send a photo?" must leave
 * sellerFirstReplyAt null and the case at awaiting_seller, or asking a question
 * would be the same act as answering.
 */
export const writeSellerMessage = async (
  client: any,
  input: { conversationId: string; sellerId: string; content: string; now: Date },
): Promise<{ id: string }> =>
  client.message.create({
    data: {
      conversationId: input.conversationId,
      senderId: String(input.sellerId),
      senderType: "seller",
      kind: "message",
      content: input.content,
      createdAt: input.now,
    },
  });

/** Tell the buyer, and the seller's other tabs, that the seller's message landed. */
export const announceSellerMessage = async (input: {
  userId: string;
  sellerId: string;
  conversationId: string;
  messageId: string;
  content: string;
  createdAt: Date;
}): Promise<void> => {
  const createdAt = input.createdAt.toISOString();
  try {
    await incrementUnseenCount(
      "user",
      input.conversationId,
      unseenMessageKey("seller", input.sellerId, createdAt),
    );
  } catch (error) {
    console.error(`Seller message ${input.messageId}: the buyer's badge was not counted:`, error);
  }
  try {
    await publishChatLive(
      [`user_${input.userId}`, `seller_${input.sellerId}`],
      JSON.stringify({
        type: "NEW_MESSAGE",
        payload: {
          id: input.messageId,
          conversationId: input.conversationId,
          senderId: input.sellerId,
          senderType: "seller",
          kind: "message",
          content: input.content,
          createdAt,
        },
      }),
    );
  } catch (error) {
    console.error(`Seller message ${input.messageId}: the live frame was not published:`, error);
  }
};

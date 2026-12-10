// A seller wrote in the conversation, and the buyer's case page said nothing.
//
// A buyer whose case sits at awaiting_seller reads "we have asked the seller for
// an answer", and when the seller is in the chat asking them a question that
// reads as being ignored. The case row had no fact for "the seller wrote but has
// not decided", so the page could not tell the two apart. This writes that fact.
//
// A message names no case, and that is the whole difficulty. A conversation is
// per pair, not per order (packages/utils/pair-conversation.ts, and
// conversationGroup has no order field), so the most a seller's message says is
// "the seller wrote to this buyer". The stamp is therefore written only when
// that buyer has exactly one case waiting at that seller's shop - the one case
// the message can be about. With two, neither is stamped and the page keeps the
// sentence that is true whether or not the seller wrote.
//
// What this is not: an answer. The case stays at awaiting_seller, the seller's 48
// hours keep running and the sweep still escalates it, because a question is not
// a decision. The answer is the help-request route's (controllers/order/cases.ts,
// answerHelpRequest), which writes help_requests.sellerFirstReplyAt, moves the
// case to open and stamps order_cases.sellerAnsweredAt in one transaction. This
// is a third, different fact, which is why the field says "messaged" and not
// "replied".
//
// It never throws. A message that was stored and delivered must not be reported
// as failed because a case could not be named, and the page's fallback sentence
// is true anyway.
import { unset } from "@packages/libs/mongo/unset";

/**
 * The cases one seller message may be stamped on: the buyer's, at that shop, at
 * awaiting_seller, and not already stamped.
 *
 * Exported and pure because a filter on an optional column is the failure that
 * does not throw (packages/libs/mongo/unset.ts): it matches no rows and the
 * feature silently does nothing. tests/unit/optional-column-filters.spec.ts
 * asserts this clause's shape.
 */
export const sellerMessagedCaseWhere = (buyerId: string, shopId: string) => ({
  userId: buyerId,
  shopId,
  status: "awaiting_seller",
  AND: [unset("sellerMessagedAt")],
});

/** The claim, written as a condition on the field it sets, the way the case
 * routes claim a row: a second message finds it set and writes nothing. */
export const sellerMessagedClaimWhere = (caseId: string) => ({
  id: caseId,
  AND: [unset("sellerMessagedAt")],
});

export type SellerMessageInput = {
  conversationId: string;
  sellerId: string;
  now?: Date;
};

export const stampCaseForSellerMessage = async (
  db: any,
  input: SellerMessageInput,
): Promise<{ caseId: string } | null> => {
  try {
    const at = input?.now ?? new Date();
    if (!input?.conversationId || !input?.sellerId) return null;
    if (Number.isNaN(at.getTime())) return null;

    const conversation = await db.conversationGroup.findUnique({
      where: { id: input.conversationId },
      select: { participantIds: true, isGroup: true },
    });
    // A group has more than two people and no single buyer. The schema comment
    // says no group exists yet; this is the guard for the day one does, rather
    // than treating the first participant that is not the sender as "the buyer".
    if (!conversation || conversation.isGroup) return null;

    const participants: string[] = conversation.participantIds ?? [];
    // The sender has to be one of exactly two people, or "the other one" is not
    // the buyer and the stamp would land on a stranger's case.
    if (participants.length !== 2 || !participants.includes(input.sellerId)) return null;
    const buyerId = participants.find((id) => id !== input.sellerId);
    if (!buyerId) return null;

    const shop = await db.shops.findUnique({
      where: { sellerId: input.sellerId },
      select: { id: true },
    });
    if (!shop?.id) return null;

    // Two is enough to answer the question the rule asks - "is this the only
    // one" - and stops the read at the second case instead of counting a list.
    const waiting = await db.order_cases.findMany({
      where: sellerMessagedCaseWhere(buyerId, shop.id),
      select: { id: true },
      take: 2,
    });
    if (!Array.isArray(waiting) || waiting.length !== 1) return null;

    const caseId = waiting[0].id;
    const written = await db.order_cases.updateMany({
      where: sellerMessagedClaimWhere(caseId),
      // The only field. No status, no escalatedAt, no sellerAnsweredAt: those
      // belong to the answer, and a message is not one.
      data: { sellerMessagedAt: at },
    });
    return written?.count === 1 ? { caseId } : null;
  } catch (error) {
    console.error(
      `seller-message-case: could not stamp a case for conversation ${input?.conversationId} (seller ${input?.sellerId}):`,
      error,
    );
    return null;
  }
};

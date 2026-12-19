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
import { incrementUnseenCount, unseenMessageKey } from "@packages/libs/redis/message.redis";
import { publishChatLive } from "@packages/libs/redis/chat-live-bus";
import { HELP_TYPE_LABELS } from "./help-request-notify";
import { orderReferenceOf } from "@packages/utils/order-number";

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

/**
 * How an order reads in a sentence: its short number when the caller has it, and the six
 * characters of the id when it does not.
 *
 * The number is what the buyer sees on their order page and what support searches by, so a
 * sentence a buyer reads should carry it. The fallback is for the callers that hold only an
 * id - a notice built from an event, or an answer written where the order row was never
 * read - and it is the same fragment those sentences printed before, so nothing regresses
 * where the number is not in hand.
 *
 * The decision itself is `orderReferenceOf`, not a copy of it. This file used to rebuild the
 * same rule, which is how a support answer and the page the buyer is looking at can start
 * naming one order two ways: the screens all read the shared helper, so the sentence has to
 * read it too. The trim is kept here because a number that arrived padded should still be
 * quoted as the number.
 */
export const orderRef = (orderId: string, orderNumber?: string | null): string =>
  orderReferenceOf({ id: orderId, orderNumber: String(orderNumber ?? "").trim() });

export const helpAnswerLine = (input: {
  orderId: string;
  /**
   * The order's short number, when the caller has read the order row. It is the word the
   * buyer's page prints and the one support searches by, and this line is the sentence a
   * buyer may paste back into search - so a caller that holds the order must pass it. The
   * fallback is the hex fragment, which the search cannot match at all.
   */
  orderNumber?: string | null;
  type: string;
  answer: HelpAnswer;
}): string => {
  const problem = HELP_TYPE_LABELS[input.type] ?? "a problem was reported";
  const ref = orderRef(input.orderId, input.orderNumber);
  return input.answer === "accept"
    ? `The seller agreed to help with the problem reported on order ${ref} (${problem}).`
    : `The seller declined to help with the problem reported on order ${ref} (${problem}).`;
};

export const helpAnswerNotification = (input: {
  orderId: string;
  orderNumber?: string | null;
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
 * Whether a write lost to another write rather than failing.
 *
 * Mongo aborts the losing side of two transactions writing the same document
 * with a write conflict, and Prisma reports that as P2034. Both mean the same
 * thing here: someone else's write got there first, so this attempt wrote
 * nothing at all and the answer is to read the state that is now committed -
 * not to answer the seller a 500 over a click they can safely repeat.
 */


/**
 * What the request records, read after a failure rather than assumed from it.
 *
 * Three reads 15ms apart by default, because a write conflict aborts the loser
 * before the winner commits: the first read after the conflict can still show
 * the request unclaimed even though the answer was written. A caller that finds
 * nothing here has proof that no answer exists, which is the only thing that
 * makes a failure safe to report as one - and it is why the default is generous:
 * a read that finds nothing rethrows, so waiting too little costs a 500 the
 * seller can retry, never a wrong sentence.
 *
 * The reads are findUnique through Prisma, which goes to the primary, so a
 * committed write is always visible to the next read. What the loop waits out is
 * the winner's remaining work, not replication lag - an assumption that holds
 * while Prisma points at the primary and would stop holding if it were ever
 * pointed at a secondary.
 */
export async function readAnswerState(
  client: any,
  helpRequestId: string,
  options: { attempts?: number; delayMs?: number } = {},
): Promise<{ sellerFirstReplyAt?: Date | null; caseOpenedAt?: Date | null } | null> {
  const attempts = options.attempts ?? 3;
  const delayMs = options.delayMs ?? 15;
  let row: any = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    row = await client.help_requests.findUnique({ where: { id: helpRequestId } });
    if (row?.sellerFirstReplyAt || row?.caseOpenedAt) return row;
    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return row;
}

/**
 * Write the answer: one system line in the pair's conversation, the stamp that
 * says the seller answered, and the buyer's notice. The caller owns the
 * transaction and the claim (a conditional write only one answer can win), so
 * this runs inside it and writes on the client it is handed.
 *
 * It opens no transaction of its own. One opened here would commit the line and
 * the notice apart from the caller's claim, which is the state this function is
 * called to prevent: a stamp committed without the line that says what it means.
 *
 * The conversation is required, not looked up here. The lookup creates a
 * conversation when the pair has none, so it has to run outside the caller's
 * transaction; a fallback here would put that create back inside it for any
 * caller that forgot to pass one.
 */
export async function recordHelpAnswer(
  client: any,
  input: {
    helpRequest: { id: string; orderId: string; userId: string; type: string };
    sellerId: string;
    answer: HelpAnswer;
    /** The pair's conversation, resolved by the caller before its transaction. */
    conversation: { id: string };
    /**
     * The order's short number, read by the caller before its transaction. The line this
     * function writes is the sentence the buyer reads in the chat and may paste back into
     * search, so it names the order the way search knows it. The fallback is the hex
     * fragment, which the number arm cannot match.
     */
    orderNumber?: string | null;
    now?: Date;
  },
): Promise<{ conversationId: string; messageId: string }> {
  const now = input.now ?? new Date();
  const { conversation } = input;

  const content = helpAnswerLine({
    orderId: input.helpRequest.orderId,
    orderNumber: input.orderNumber ?? null,
    type: input.helpRequest.type,
    answer: input.answer,
  });

  // Both writes or neither, because the caller's transaction is the boundary:
  // apart, a line that landed with no notice left the buyer reading an answer
  // the seller's retry would write again, and a notice that landed with no line
  // told the buyer to open a chat with nothing in it.
  const message = await client.message.create({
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

  await client.notifications.create({
    data: {
      ...helpAnswerNotification({
        orderId: input.helpRequest.orderId,
        orderNumber: input.orderNumber ?? null,
        type: input.helpRequest.type,
        answer: input.answer,
        conversationId: conversation.id,
      }),
      creatorId: input.sellerId,
      receiverId: input.helpRequest.userId,
    },
  });

  return { conversationId: conversation.id, messageId: message?.id ?? "" };
}

/**
 * Tell the buyer, live, that the line landed.
 *
 * Called after the answer's transaction commits, never inside it: a publish that
 * fails must not roll back an answer the seller gave. The seller's action is the
 * fact; this is the telling of it.
 *
 * Two things the buyer's screen needs, and both were missing while the answer was
 * written straight into the collection (row 493):
 *
 * - the frame, so a reader with the conversation open draws the line instead of
 *   learning about it on the next refetch;
 * - the unseen member, so a reader who is elsewhere sees a count. Without it the
 *   notice the transaction writes depends on the buyer noticing a bubble in a
 *   list they had no reason to open.
 *
 * The key is the one both inboxes build from the row (packages/utils/
 * chat-seen-keys): the sender of a system line is nobody, so both sides compute
 * the same string from the zero id and the row's own timestamp.
 *
 * Best effort throughout: a failure here costs a live update, not the answer, and
 * the row is already committed.
 */
export async function announceHelpAnswer(input: {
  userId: string;
  conversationId: string;
  messageId: string;
  content: string;
  createdAt: Date;
}): Promise<void> {
  const createdAt = input.createdAt.toISOString();

  try {
    await incrementUnseenCount(
      "user",
      input.conversationId,
      unseenMessageKey(SYSTEM_SENDER_TYPE, SYSTEM_SENDER_ID, createdAt),
    );
  } catch (error) {
    console.error(`Help answer ${input.messageId}: the buyer's badge was not counted:`, error);
  }

  try {
    await publishChatLive(
      [`user_${input.userId}`],
      JSON.stringify({
        type: "NEW_MESSAGE",
        payload: {
          id: input.messageId,
          conversationId: input.conversationId,
          senderId: SYSTEM_SENDER_ID,
          senderType: SYSTEM_SENDER_TYPE,
          // The inboxes draw a line as a system line when either the kind or the
          // sender type says so, so a frame carrying only the sender type still
          // renders as the platform's sentence rather than the seller's.
          kind: "system",
          content: input.content,
          createdAt,
        },
      }),
    );
  } catch (error) {
    console.error(`Help answer ${input.messageId}: the buyer's live frame was not published:`, error);
  }
}

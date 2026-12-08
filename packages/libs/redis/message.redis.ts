import redis from "./index";

// Presence and unread badges are best effort: when Redis is down the chat
// itself must keep working, so these helpers never throw.
//
// The badge has one source of truth: a per-conversation set holding the key of
// every message that arrived unseen. A set instead of a counter, because the
// same message can be counted twice - a Kafka redelivery, a socket retry, the
// socket path and the consumer both handling one message - and SADD of the same
// member leaves the count unchanged. Reading the conversation clears the set,
// and the set expires so an inbox nobody opens cannot leak Redis memory.
const UNSEEN_TTL_SECONDS = 30 * 24 * 60 * 60;

const unseenKey = (receiverType: "user" | "seller", conversationId: string) =>
  `unseen_msgs:${receiverType}_${conversationId}`;

// Older code kept a plain string counter under this name. It had no TTL and
// drifted from the socket's in-memory count, so it is retired: nothing writes or
// reads it any more. It is expired from the write path below, so a key left
// behind by the old code ages out with the set instead of sitting in Redis
// forever.
const legacyKey = (receiverType: "user" | "seller", conversationId: string) =>
  `unseen:${receiverType}_${conversationId}`;

// A message is identified by who sent it and when, which both the socket and
// the Kafka consumer know before the row exists.
export const unseenMessageKey = (
  senderType: string,
  senderId: string,
  createdAt: string,
) => `${senderType}:${senderId}:${createdAt}`;

// True when the member was added. False when redis could not take it, which is
// not the same as "nothing unseen": the caller must not read the count back and
// publish it as if this message were in it (row 384, the other half). A read that
// fails is handled at getUnseenCount; a write that fails is handled here.
export const incrementUnseenCount = async (
  receiverType: "user" | "seller",
  conversationId: string,
  messageKey: string,
): Promise<boolean> => {
  try {
    const key = unseenKey(receiverType, conversationId);
    await redis.sadd(key, messageKey);
    await redis.expire(key, UNSEEN_TTL_SECONDS);
    // The retired counter key is the one piece of old state with no expiry of
    // its own, and nothing deletes it now that a read clears per message. It is
    // expired here, from a path that already runs once per message on this
    // conversation, so it ages out with the set and no sweep has to exist.
    await redis.expire(legacyKey(receiverType, conversationId), UNSEEN_TTL_SECONDS);
    return true;
  } catch (error) {
    console.error(
      `Failed to count ${messageKey} in ${conversationId}: the badge is short one message and nothing rebuilds it:`,
      error,
    );
    return false;
  }
};

// Zero is a fact: nothing in this conversation is unseen. A read that failed is
// not that fact, so it comes back as undefined and the caller decides what to
// publish. Collapsing the two is row 384 - during a Redis blip the send path
// told the receiver "0 unread" while the member for the message it had just
// delivered was never added, so the badge stayed wrong until the next message
// in the thread and nothing ever reconciled it.
export const getUnseenCount = async (
  receiverType: "user" | "seller",
  conversationId: string
): Promise<number | undefined> => {
  try {
    const count = await redis.scard(unseenKey(receiverType, conversationId));
    // A non-finite answer is a read we cannot trust either, and publishing it as
    // a number would be the same lie in a different shape.
    return Number.isFinite(count) ? count : undefined;
  } catch (error) {
    console.error("Failed to read unseen count:", error);
    return undefined;
  }
};

// Clearing only what was actually seen.
//
// The set holds one member per unseen message, so removing the members the
// client rendered leaves the ones it never reached in place - which is the
// difference between opening a thread and reading it. There is no whole-
// conversation clear any more, and deliberately no fallback to one when the list
// is empty: a caller that sends no keys has not told us what it saw, and
// guessing "everything" is the bug this exists to stop.
export const clearSeenMessages = async (
  receiverType: "user" | "seller",
  conversationId: string,
  messageKeys: string[]
) => {
  if (messageKeys.length === 0) return;
  try {
    await redis.srem(unseenKey(receiverType, conversationId), ...messageKeys);
  } catch (error) {
    console.error("Failed to clear the seen messages:", error);
  }
};


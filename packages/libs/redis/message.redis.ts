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
// drifted from the socket's in-memory count, so it is retired: reads ignore it,
// and clearing a conversation deletes it.
const legacyKey = (receiverType: "user" | "seller", conversationId: string) =>
  `unseen:${receiverType}_${conversationId}`;

// A message is identified by who sent it and when, which both the socket and
// the Kafka consumer know before the row exists.
export const unseenMessageKey = (
  senderType: string,
  senderId: string,
  createdAt: string,
) => `${senderType}:${senderId}:${createdAt}`;

export const incrementUnseenCount = async (
  receiverType: "user" | "seller",
  conversationId: string,
  messageKey: string,
) => {
  try {
    const key = unseenKey(receiverType, conversationId);
    await redis.sadd(key, messageKey);
    await redis.expire(key, UNSEEN_TTL_SECONDS);
  } catch (error) {
    console.error("Failed to increment unseen count:", error);
  }
};

export const getUnseenCount = async (
  receiverType: "user" | "seller",
  conversationId: string
): Promise<number> => {
  try {
    const count = await redis.scard(unseenKey(receiverType, conversationId));
    return Number.isFinite(count) ? count : 0;
  } catch (error) {
    console.error("Failed to read unseen count:", error);
    return 0;
  }
};

export const clearUnseenCount = async (
  receiverType: "user" | "seller",
  conversationId: string
) => {
  try {
    await redis.del(unseenKey(receiverType, conversationId));
    await redis.del(legacyKey(receiverType, conversationId));
  } catch (error) {
    console.error("Failed to clear unseen count:", error);
  }
};

// Reads an online:* key; answers false when Redis is unreachable.
export const isOnlineKey = async (key: string): Promise<boolean> => {
  try {
    return !!(await redis.get(key));
  } catch (error) {
    console.error("Failed to read online status:", error);
    return false;
  }
};

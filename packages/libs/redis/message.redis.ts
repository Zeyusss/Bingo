import redis from "./index";

// Presence and unread badges are best effort: when Redis is down the chat
// itself must keep working, so these helpers never throw.
export const incrementUnseenCount = async (
  receiverType: "user" | "seller",
  conversationId: string
) => {
  try {
    const key = `unseen:${receiverType}_${conversationId}`;
    await redis.incr(key);
  } catch (error) {
    console.error("Failed to increment unseen count:", error);
  }
};

export const getUnseenCount = async (
  receiverType: "user" | "seller",
  conversationId: string
): Promise<number> => {
  try {
    const key = `unseen:${receiverType}_${conversationId}`;
    const count = await redis.get(key);
    return parseInt(count || "0");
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
    const key = `unseen:${receiverType}_${conversationId}`;
    await redis.del(key);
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

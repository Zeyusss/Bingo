import { randomUUID } from "crypto";
import redis from "./index";

// The chat live bus, defined once.
//
// Chat frames cross replicas through a Redis pub/sub channel: the sender's
// process publishes one event naming the socket keys it is for, and every
// replica - the publisher included - delivers it to the sockets it holds. The
// channel name and the envelope are a contract between processes, so they live
// here rather than in the service that first needed them: the order service
// publishes a frame of its own now (the seller's answer to a help request, row
// 493), and a second copy of this shape would agree today and drift later.
//
// This is best effort and deliberately not a queue. Pub/sub keeps no history, so
// a replica that is not subscribed when an event goes out never sees it. Every
// chat message is stored before it is published, so nothing is lost; a client
// that reconnects refetches.

export const chatLiveChannel = (
  namespace = process.env.CHAT_BUS_NAMESPACE || "bingo",
) => `${namespace}:chat:live`;

export type ChatLiveEvent = { v: 1; id: string; keys: string[]; payload: string };

export const chatLiveEvent = (keys: string[], payload: string): ChatLiveEvent => ({
  v: 1,
  id: randomUUID(),
  keys,
  payload,
});

export const isChatLiveEvent = (value: any): value is ChatLiveEvent =>
  value?.v === 1 && Array.isArray(value.keys) && typeof value.payload === "string";

/**
 * Hand one frame to the bus. True when Redis took it, which says nothing about
 * receipt: the target may be mid-reconnect, and the caller that gets false has
 * to deliver to its own sockets itself.
 */
export const publishChatLive = async (keys: string[], payload: string): Promise<boolean> => {
  if (keys.length === 0) return false;
  try {
    await redis.publish(chatLiveChannel(), JSON.stringify(chatLiveEvent(keys, payload)));
    return true;
  } catch (error) {
    console.error("Live bus publish failed:", error);
    return false;
  }
};

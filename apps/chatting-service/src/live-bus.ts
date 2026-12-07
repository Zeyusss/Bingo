// Live delivery across replicas.
//
// Each process only knows its own sockets, so a message for a person connected
// to another replica was answered "offline, queued" by the sender's process -
// a lie, because that person was online. The bus fixes it without any process
// needing to know where anyone is: the sender's replica publishes one event
// naming the target socket keys, every replica (the publisher included)
// receives it, and each writes to the sockets it holds. Nobody looks a user up,
// so there is no map to lag behind.
//
// This is best effort and deliberately not a queue. Redis pub/sub keeps no
// history: a replica that is not subscribed when an event goes out never sees
// it. Every message is stored before it is published, so nothing is lost, and a
// client that reconnects refetches. When the subscriber's own connection drops
// and comes back, the reconcile listeners run so local clients can be told to
// refetch what they may have missed. A Redis outage therefore means no instant
// cross-replica delivery; that is the accepted trade, and the fallback below
// keeps a single replica delivering to its own sockets.
import redis from "@packages/libs/redis";
import {
  chatLiveChannel,
  chatLiveEvent,
  isChatLiveEvent,
  type ChatLiveEvent as LiveEvent,
} from "@packages/libs/redis/chat-live-bus";

// The channel and the envelope are defined in packages/libs/redis/chat-live-bus,
// so this process and the order service publish the same shape (row 493).
const channel = () => chatLiveChannel();

type Deliver = (key: string, payload: string) => void;

let active = false;
let starting: Promise<void> | null = null;
let subscriber: ReturnType<typeof redis.duplicate> | null = null;

const delivers = new Set<Deliver>();
const reconciles = new Set<() => void>();

export const liveBusActive = () => active;

// A server registers how to reach its own sockets. Returns the unregister, so a
// server that stops does not keep receiving frames for sockets it no longer has.
export const registerDeliver = (deliver: Deliver) => {
  delivers.add(deliver);
  return () => delivers.delete(deliver);
};

// The sockets this process holds, and only those. A caller whose publish did not
// reach Redis uses this, because no subscriber will bring the frame back.
export const deliverLocal = (keys: string[], payload: string) => {
  for (const key of keys) {
    delivers.forEach((deliver) => deliver(key, payload));
  }
};

export const onBusReconcile = (listener: () => void) => {
  reconciles.add(listener);
  return () => reconciles.delete(listener);
};

// True when the event was handed to Redis. That says nothing about receipt: a
// browser may still be mid-reconnect. A caller that gets false has to deliver to
// its own sockets itself, because no subscriber will.
export const publishLive = async (keys: string[], payload: string): Promise<boolean> => {
  if (!active || keys.length === 0) return false;
  const event: LiveEvent = chatLiveEvent(keys, payload);
  try {
    await redis.publish(channel(), JSON.stringify(event));
    return true;
  } catch (error) {
    console.error("Live bus publish failed:", error);
    return false;
  }
};

export const startLiveBus = async () => {
  if (starting) return starting;
  // A test double, or a Redis client that cannot duplicate a connection: the
  // bus stays off and every caller falls back to its own sockets.
  if (typeof (redis as any).duplicate !== "function") {
    console.warn("Live bus unavailable: Redis client cannot open a subscriber. Delivery stays local.");
    return;
  }
  starting = (async () => {
    const sub = (redis as any).duplicate();
    subscriber = sub;
    let wasReady = false;
    sub.on("error", (error: any) => console.error("Live bus subscriber error:", error?.message));
    sub.on("close", () => {
      // Events published while this connection is down are gone. Stop claiming
      // the bus delivers, so senders fall back to their own sockets.
      active = false;
    });
    sub.on("ready", async () => {
      try {
        await sub.subscribe(channel());
      } catch (error) {
        console.error("Live bus subscribe failed:", error);
        return;
      }
      active = true;
      // The first ready is startup. Any later one is a reconnect after a gap,
      // and the gap is what the local clients have to be told about.
      if (wasReady) reconciles.forEach((listener) => listener());
      wasReady = true;
    });
    sub.on("message", (_channel: string, raw: string) => {
      let event: LiveEvent;
      try {
        event = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isChatLiveEvent(event)) return;
      deliverLocal(
        event.keys.filter((key) => typeof key === "string"),
        event.payload,
      );
    });
    await sub.connect().catch((error: any) => {
      console.error("Live bus could not connect; delivery stays local:", error?.message);
    });
  })();
  return starting;
};

export const stopLiveBus = async () => {
  active = false;
  starting = null;
  const sub = subscriber;
  subscriber = null;
  if (!sub) return;
  try {
    await sub.quit();
  } catch {
    sub.disconnect();
  }
};

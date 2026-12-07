import * as dotenv from "dotenv";

import { requireEnv } from "@packages/libs/validation/requireEnv";
dotenv.config();
requireEnv("DATABASE_URL", "INTERNAL_SERVICE_TOKEN");

import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import { installGracefulShutdown } from "@packages/libs/lifecycle";
import {
  updateUserAnalytics,
  updateShopAnalytics,
} from "./services/analytics.service";

const consumer = kafka.consumer({ groupId: "user-events-group" });

type QueuedEvent = {
  event: any;
  topic: string;
  partition: number;
  offset: string;
  // Row 137: how many passes have tried this event's write and failed. A failed
  // write used to be logged and left behind - the offset moved past it and
  // nothing ever tried it again. It is retried on every pass now, and this
  // counter is what keeps a payload the store will never accept from holding
  // its partition forever.
  attempts?: number;
};

// Forty passes of the 3-second tick, about two minutes: long enough to ride out
// a store restart or a burst of write conflicts, short enough that an event the
// store refuses for good cannot wedge a partition or grow the queue without
// bound. What the cap costs is said in the log line, not left implied.
const MAX_WRITE_ATTEMPTS = 40;

const eventQueue: QueuedEvent[] = [];

// The batch currently being written, if any. A drain joins it rather than
// returning at once: a batch mid-write is exactly what a shutdown has to wait
// for, and an early return there made onDrained's processQueue() a no-op in the
// one case it exists for, while disconnect raced the commit.
let inFlight: Promise<void> | null = null;

const validActions = [
  "add_to_wishlist",
  "add_to_cart",
  "product_view",
  "remove_from_cart",
  "remove_from_wishlist",
  // "purchase" is not a beacon action: the order service records a purchase
  // when an order completes, so this consumer has nothing to add for one.
];

// One event's writes, as the batch retries them. Both handlers throw now
// (analytics.service.ts, row 137): they used to catch their own errors and
// return, so this batch could not tell a stored event from a lost one.
const applyEvent = async (event: any) => {
  if (event.action === "shop_visit") {
    await updateShopAnalytics(event);
    return;
  }
  if (!event.action || !validActions.includes(event.action)) return;
  await updateUserAnalytics(event);
};

const runBatch = async () => {
  const queued = [...eventQueue];
  eventQueue.length = 0;

  // The newest offset this pass may commit, per partition: the last one whose
  // write landed. A failure stops that partition there, so a later offset is
  // never committed past the gap.
  const commitUpTo = new Map<
    string,
    { topic: string; partition: number; offset: bigint }
  >();
  const blocked = new Set<string>();
  const retry: QueuedEvent[] = [];

  for (const q of queued) {
    const key = `${q.topic}:${q.partition}`;
    // Everything behind a failed event waits with it: committing a newer offset
    // in the same partition would skip the one that failed.
    if (blocked.has(key)) {
      retry.push(q);
      continue;
    }
    try {
      await applyEvent(q.event);
    } catch (error) {
      blocked.add(key);
      const attempts = (q.attempts ?? 0) + 1;
      if (attempts >= MAX_WRITE_ATTEMPTS) {
        console.error(
          `[kafka-service] abandoning ${key}@${q.offset} after ${attempts} failed writes; its offset is committed past and the event is lost:`,
          error,
        );
        // The decision to move past it has to be recorded, or the offset stays
        // behind and a restart replays the same doomed event for another two
        // minutes.
        commitUpTo.set(key, {
          topic: q.topic,
          partition: q.partition,
          offset: BigInt(q.offset),
        });
        continue;
      }
      retry.push({ ...q, attempts });
      console.error(
        `[kafka-service] ${key}@${q.offset} was not written (attempt ${attempts}/${MAX_WRITE_ATTEMPTS}); it is retried on the next pass and its offset stays behind:`,
        error,
      );
      continue;
    }
    commitUpTo.set(key, {
      topic: q.topic,
      partition: q.partition,
      offset: BigInt(q.offset),
    });
  }

  // Back at the front, in their original order, so the next pass retries them
  // before anything that arrived while they were waiting.
  if (retry.length > 0) eventQueue.unshift(...retry);

  // Acknowledge only after the batch ran: with auto-commit, a crash between
  // push and process would lose the events silently. A partition whose event
  // failed is not committed at all, so those records are redelivered.
  if (commitUpTo.size === 0) return;
  try {
    await consumer.commitOffsets(
      [...commitUpTo.values()].map(({ topic, partition, offset }) => ({
        topic,
        partition,
        offset: (offset + 1n).toString(),
      })),
    );
  } catch (error) {
    // The events are processed; a failed commit only means they are delivered
    // again, and the analytics writes are applied twice - the at-least-once
    // cost that was already here, unchanged by this patch.
    console.error("Error committing users-events offsets:", error);
  }
};

export const processQueue = async () => {
  // Joining the in-flight batch is the whole point: the caller that must not
  // race a write (the shutdown's onDrained) gets a promise that settles when
  // the commit has run, and if it is still writing at the bound the shutdown
  // reports it as abandoned instead of cutting it.
  if (inFlight) return inFlight;
  if (eventQueue.length === 0) return;
  inFlight = runBatch().finally(() => {
    inFlight = null;
  });
  return inFlight;
};

type UsersEventMessage = {
  topic: string;
  partition: number;
  message: { value: Buffer | null; offset: string };
};

// Queues one message for the batch that processQueue commits.
//
// A message with no value is a tombstone or a filtered record, and it still has
// an offset. Offsets are committed from the newest message in the batch, so
// returning early on a null would leave that offset behind the next committed
// one and it would never be redelivered - the message is skipped by Kafka for
// good. It is queued as a placeholder so it is passed over on purpose, the same
// way the parse-failure path below does, and logged so a stream of them is
// visible.
export const queueKafkaMessage = async ({
  topic,
  partition,
  message,
}: UsersEventMessage) => {
  if (!message.value) {
    console.warn(
      `[kafka-service] ${topic}:${partition}@${message.offset} has no value; committing past it`,
    );
    eventQueue.push({ event: {}, topic, partition, offset: message.offset });
    return;
  }
  let event;
  try {
    event = JSON.parse(message.value.toString());
  } catch (error) {
    console.error("Skipping a users-events message that is not valid JSON:", error);
    // still queued (as an empty event) so its offset gets committed
    event = {};
  }
  // JSON.parse accepts any JSON value, not just an object: the bytes `null`
  // parse to null, and `5` to a number. `event.action` on either throws inside
  // the batch, after the queue has been emptied and before the commit, so the
  // batch is lost and the same records come back on every pass. Same fallback
  // as a parse failure, so the offset still moves.
  if (!event || typeof event !== "object") event = {};
  eventQueue.push({ event, topic, partition, offset: message.offset });
};

// The interval only starts the next pass, so it does not await this one, and the
// promise can reject: a payload that parses to something other than an object
// used to throw in the batch, and any future throw there has the same shape.
// Without a catch that rejection is unhandled, and Node reports it and exits;
// with one it is a logged error and the next pass still runs.
setInterval(() => {
  processQueue().catch((error) => console.error("Error draining users-events:", error));
}, 3000); // 3 sec

//kafka consumer
export const consumeKafkaMessages = async () => {
  if (!kafkaEnabled) {
    console.log("Kafka is off, user events are not consumed");
    return;
  }
  await consumer.connect();
  await consumer.subscribe({ topic: "users-events", fromBeginning: false });
  await consumer.run({ autoCommit: false, eachMessage: queueKafkaMessage });
};

consumeKafkaMessages().catch(console.error);

// The eleventh service, and the one where an unclean exit loses work rather
// than a request: there is no HTTP server here, so the only thing to drain is
// the consumer.
installGracefulShutdown({
  service: "kafka-service",
  onDrained: async () => {
    // Run the queue once more before disconnecting. Offsets are committed only
    // after a batch has been processed (see processQueue), and disconnect()
    // does not commit anything outstanding, so without this pass a drain drops
    // up to one 3-second tick of processed-but-uncommitted work. Kafka
    // redelivers those, so it is duplicates rather than loss, and the handlers
    // tolerate repeats - but the pass makes the window one batch instead of one
    // tick.
    await processQueue();
    await consumer.disconnect();
  },
});

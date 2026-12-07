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

type QueuedEvent = { event: any; topic: string; partition: number; offset: string };

const eventQueue: QueuedEvent[] = [];

// The batch currently being written, if any. A drain joins it rather than
// returning at once: a batch mid-write is exactly what a shutdown has to wait
// for, and an early return there made onDrained's processQueue() a no-op in the
// one case it exists for, while disconnect raced the commit.
let inFlight: Promise<void> | null = null;

// The reason for the drop, kept with the offset so the one line says why as well as
// where. First line of the message only, trimmed, so the record stays one greppable line.
const describe = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  const first = message.split("\n")[0].trim() || "no message";
  return first.length > 200 ? `${first.slice(0, 200)}...` : first;
};

const runBatch = async () => {
  const queued = [...eventQueue];
  eventQueue.length = 0;
  // Every event whose write failed, kept so the commit can say what it is covering.
  const dropped: { q: QueuedEvent; reason: string }[] = [];
  for (const q of queued) {
    const event = q.event;
    if (event.action === "shop_visit") {
      try {
        await updateShopAnalytics(event);
      } catch (error) {
        console.error("Error processing shop analytics:", error);
        dropped.push({ q, reason: describe(error) });
      }
    }
    const validActions = [
      "add_to_wishlist",
      "add_to_cart",
      "product_view",
      "remove_from_cart",
      "remove_from_wishlist",
      // "purchase" is not a beacon action: the order service records a purchase
      // when an order completes, so this consumer has nothing to add for one.
    ];
    if (!event.action || !validActions.includes(event.action)) {
      continue;
    }
    try {
      await updateUserAnalytics(event);
    } catch (error) {
      console.error("Error processing event:", error);
      dropped.push({ q, reason: describe(error) });
    }
  }
  // Acknowledge only after the batch ran: with auto-commit, a crash between
  // push and process would lose the events silently.
  const latestByPartition = new Map<string, { topic: string; partition: number; offset: bigint }>();
  for (const q of queued) {
    const key = `${q.topic}:${q.partition}`;
    const offset = BigInt(q.offset);
    const current = latestByPartition.get(key);
    if (!current || offset > current.offset) latestByPartition.set(key, { topic: q.topic, partition: q.partition, offset });
  }
  try {
    await consumer.commitOffsets(
      [...latestByPartition.values()].map(({ topic, partition, offset }) => ({
        topic,
        partition,
        offset: (offset + 1n).toString(),
      })),
    );

    // The commit above covers every event in this batch for its partition, including
    // the ones whose write failed: their offsets move past them here and Kafka will
    // not deliver them again. One line per dropped event, with the offset in it -
    // the console.error above names the failure but not where the record was, which
    // leaves the loss real and unrecoverable. With the offset a person can replay
    // from it by hand, so this line is the difference between a lost event and a
    // found one.
    // A log line must never be able to affect the batch, or be mistaken for a commit
    // failure: the commit above has already succeeded, and a throw here would reach
    // the catch below and print "Error committing" for a commit that worked, losing
    // every remaining drop line with it. Swallowed rather than moved after the
    // commit, where a throw would reject a run whose offsets are already committed.
    try {
      for (const { q, reason } of dropped) {
        const committed = latestByPartition.get(`${q.topic}:${q.partition}`);
        // Defensive only: a dropped event is always in the batch its own partition's
        // commit was computed from, so this cannot be true today. It stays so that a
        // future change to how the commit is computed cannot make the line claim a
        // commit that did not cover the record.
        if (!committed || BigInt(q.offset) > committed.offset) continue;
        console.error(
          `[kafka-service] dropped ${q.topic}:${q.partition}@${q.offset}: its write failed and ` +
            `${q.topic}:${q.partition}@${committed.offset} is committed past it, so this record will ` +
            `not be redelivered. origin=${q.topic}/${q.partition}/${q.offset} ` +
            `action=${(q.event as any)?.action ?? "none"} productId=${(q.event as any)?.productId ?? "none"} ` +
            `userId=${(q.event as any)?.userId ?? "none"} reason=${reason}`,
        );
      }
    } catch {
      // Nothing to do: the record of the drop is the thing that failed.
    }
  } catch (error) {
    // The events are processed; a failed commit only means they are
    // delivered again, and the handlers tolerate repeats.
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

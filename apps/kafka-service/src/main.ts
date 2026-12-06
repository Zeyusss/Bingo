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

let isProcessing = false;
export const processQueue = async () => {
  if (isProcessing || eventQueue.length === 0) return;
  isProcessing = true;
  const queued = [...eventQueue];
  eventQueue.length = 0;
  const events = queued.map((q) => q.event);
  try {
    for (const event of events) {
      if (event.action === "shop_visit") {
        try {
          await updateShopAnalytics(event);
        } catch (error) {
          console.error("Error processing shop analytics:", error);
        }
      }
      const validActions = [
        "add_to_wishlist",
        "add_to_cart",
        "product_view",
        "remove_from_cart",
        "remove_from_wishlist",
        "purchase",
      ];
      if (!event.action || !validActions.includes(event.action)) {
        continue;
      }
      try {
        await updateUserAnalytics(event);
      } catch (error) {
        console.error("Error processing event:", error);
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
    } catch (error) {
      // The events are processed; a failed commit only means they are
      // delivered again, and the handlers tolerate repeats.
      console.error("Error committing users-events offsets:", error);
    }
  } finally {
    isProcessing = false;
  }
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
  eventQueue.push({ event, topic, partition, offset: message.offset });
};

setInterval(processQueue, 3000); // 3 sec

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

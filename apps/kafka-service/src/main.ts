import * as dotenv from "dotenv";

import { requireEnv } from "@packages/libs/validation/requireEnv";
dotenv.config();
requireEnv("DATABASE_URL", "INTERNAL_SERVICE_TOKEN");

import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import {
  updateUserAnalytics,
  updateShopAnalytics,
} from "./services/analytics.service";

const consumer = kafka.consumer({ groupId: "user-events-group" });

type QueuedEvent = { event: any; topic: string; partition: number; offset: string };

const eventQueue: QueuedEvent[] = [];

let isProcessing = false;
const processQueue = async () => {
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

setInterval(processQueue, 3000); // 3 sec

//kafka consumer
export const consumeKafkaMessages = async () => {
  if (!kafkaEnabled) {
    console.log("Kafka is off, user events are not consumed");
    return;
  }
  await consumer.connect();
  await consumer.subscribe({ topic: "users-events", fromBeginning: false });
  await consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message }) => {
      if (!message.value) return;
      let event;
      try {
        event = JSON.parse(message.value.toString());
      } catch (error) {
        console.error("Skipping a users-events message that is not valid JSON:", error);
        // still queued (as an empty event) so its offset gets committed
        event = {};
      }
      eventQueue.push({ event, topic, partition, offset: message.offset });
    },
  });
};

consumeKafkaMessages().catch(console.error);

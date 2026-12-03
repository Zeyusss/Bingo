import {kafka, kafkaEnabled} from "@packages/libs/kafka";
import prisma from "@packages/libs/prisma";
import {Consumer, EachBatchPayload, KafkaMessage} from "kafkajs";
import { incrementUnseenCount } from "@packages/libs/redis/message.redis";

interface BufferedMessage {
    conversationId : string;
    senderId : string;
    senderType : string;
    content : string;
    createdAt: string;
}

const TOPIC = "chat.new_message";
const GROUP_ID = "chat-message-db-writer";

const isValidMessage = (parsed: any): parsed is BufferedMessage => {
    const required = ["conversationId", "senderId", "senderType", "content"];
    return required.every((f) => typeof parsed?.[f] === "string" && parsed[f].trim() !== "");
};

// Offsets are resolved only after the messages are durably in Mongo. The old
// design buffered for 3 seconds with auto-commit on, so a crash or a failed
// insert lost every buffered message while Kafka believed they were handled.
// Poison messages (unparseable or malformed) are resolved and skipped - they
// must not block the partition - but anything worth keeping is retried until
// it lands. At-least-once means a redelivered batch can duplicate rows; that
// beats losing chat history.
export async function startConsumer(){
    if(!kafkaEnabled){
        console.log("Kafka is off, chat consumer not started");
        return;
    }
    const consumer:Consumer = kafka.consumer({groupId:GROUP_ID});
    await consumer.connect();
    await consumer.subscribe({topic:TOPIC,fromBeginning : false});
    console.log(`Kafka consumer connected and subscribed to "${TOPIC}."`);

    await consumer.run({
        autoCommit: false,
        eachBatchAutoResolve: false,
        eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary }: EachBatchPayload) => {
            const valid: { msg: BufferedMessage; offset: string }[] = [];

            for (const message of batch.messages as KafkaMessage[]) {
                if (!message.value) {
                    resolveOffset(message.offset);
                    continue;
                }
                try {
                    const parsed = JSON.parse(message.value.toString());
                    if (!isValidMessage(parsed)) {
                        console.error("chat-message.consumer: dropping malformed message", parsed);
                        resolveOffset(message.offset);
                        continue;
                    }
                    valid.push({ msg: parsed, offset: message.offset });
                } catch (error) {
                    console.error("Failed to parse kafka message:", error);
                    resolveOffset(message.offset);
                }
            }

            if (valid.length > 0) {
                // Throws on failure: no offset below resolves, so the batch is
                // redelivered instead of lost.
                await prisma.message.createMany({
                    data: valid.map(({ msg }) => ({
                        conversationId: msg.conversationId,
                        senderId: msg.senderId,
                        senderType: msg.senderType,
                        content: msg.content,
                        createdAt: new Date(msg.createdAt),
                    })),
                });
                for (const { offset } of valid) resolveOffset(offset);

                // Unseen counters are best effort after the insert: a failed
                // increment must not force a redelivery of written messages.
                for (const { msg } of valid) {
                    const receiverType = msg.senderType === "user" ? "seller" : "user";
                    try {
                        await incrementUnseenCount(receiverType, msg.conversationId);
                    } catch (error) {
                        console.error("Failed to update unseen count:", error);
                    }
                }
            }

            await heartbeat();
            await commitOffsetsIfNecessary();
        }
    });
}

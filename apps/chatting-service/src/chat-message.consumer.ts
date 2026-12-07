import {kafka, kafkaEnabled} from "@packages/libs/kafka";
import {createHash} from "crypto";
import prisma from "@packages/libs/prisma";
import {Consumer, EachBatchPayload, KafkaMessage} from "kafkajs";
import { incrementUnseenCount, unseenMessageKey } from "@packages/libs/redis/message.redis";

interface BufferedMessage {
    conversationId : string;
    senderId : string;
    senderType : string;
    content : string;
    createdAt: string;
    // Row 383: the producer sends the id the client drew for its bubble, which
    // is the row's idempotency key. A message published before this existed has
    // none, and falls back to a key built from the sender and the millisecond -
    // the old behaviour, kept only for those already in the topic.
    clientMessageId? : string;
}

const idempotencyKey = (msg: BufferedMessage): string =>
    msg.clientMessageId?.trim() ||
    // Row 433: the fallback is for a message published without a client id - an
    // instance running the previous build during a deploy, or a record already
    // in the topic from before the id existed. It used to be
    // `legacy:<senderId>:<createdAt>`, which merged two different messages one
    // sender wrote in the same millisecond: the second insert hit the unique
    // index, the consumer read that as "already stored", resolved the offset and
    // the message was gone with only a log line. The content is part of the key
    // now, so a redelivery still answers the index and a different message does
    // not. Two byte-identical messages in the same millisecond still share a key,
    // which is the one case this cannot tell apart from a replay.
    `legacy:${msg.senderId}:${msg.createdAt}:${createHash("sha256").update(msg.content).digest("hex")}`;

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
// it lands. At-least-once delivery is handled by the message's unique index:
// a redelivered message is already stored, so it is skipped rather than
// failing the batch for good.

// Prisma reports a unique-index hit as P2002; the raw Mongo error is 11000.
const isDuplicateKey = (error: any) =>
    error?.code === "P2002" || error?.code === 11000;
export async function startConsumer(){
    if(!kafkaEnabled){
        console.log("Kafka is off, chat consumer not started");
        return;
    }
    const consumer:Consumer = kafka.consumer({groupId:GROUP_ID});
    // kafkajs restarts the consumer itself after most errors (restart: true).
    // When it gives up, nothing writes chat messages any more, so exit and let
    // the orchestrator restart the service.
    consumer.on(consumer.events.CRASH, (event) => {
        console.error("chat-message.consumer: crashed.", event.payload.error);
        if (!event.payload.restart) {
            process.exit(1);
        }
    });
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
                // One row at a time, so a message that is already stored cannot
                // wedge the partition: the unique index answers P2002, the
                // offset resolves, and the next message still gets written.
                for (const { msg, offset } of valid) {
                    let storedHere = true;
                    try {
                        await prisma.message.create({
                            data: {
                                conversationId: msg.conversationId,
                                senderId: msg.senderId,
                                senderType: msg.senderType,
                                content: msg.content,
                                // Row 383: the same key the socket wrote the row
                                // under, so a redelivery is answered by the
                                // unique index instead of stored twice.
                                clientMessageId: idempotencyKey(msg),
                                createdAt: new Date(msg.createdAt),
                            },
                        });
                    } catch (error) {
                        // A real write failure (database down) must still
                        // redeliver, so only a duplicate is swallowed.
                        if (!isDuplicateKey(error)) throw error;
                        storedHere = false;
                        console.log(`chat-message.consumer: message already stored in ${msg.conversationId}, skipping`);
                    }

                    resolveOffset(offset);

                    // A row this consumer did not write was written by the
                    // socket that sent it, which counted the badge already -
                    // and that member may have been read and cleared since. The
                    // old code counted it again here, which resurrected a badge
                    // for a message the reader had already seen. So the count
                    // happens only for a row this consumer stored itself.
                    if (!storedHere) continue;

                    // Unseen counters are best effort after the insert: a
                    // failed increment must not force a redelivery of written
                    // messages. The key is the message itself, so a redelivery
                    // of a row this consumer wrote counts it once.
                    const receiverType = msg.senderType === "user" ? "seller" : "user";
                    try {
                        await incrementUnseenCount(
                            receiverType,
                            msg.conversationId,
                            unseenMessageKey(msg.senderType, msg.senderId, msg.createdAt),
                        );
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

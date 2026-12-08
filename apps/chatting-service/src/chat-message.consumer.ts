import {kafka, kafkaEnabled} from "@packages/libs/kafka";
import {createHash} from "crypto";
import prisma from "@packages/libs/prisma";
import {Consumer, EachBatchPayload, KafkaMessage} from "kafkajs";
import { incrementUnseenCount, unseenMessageKey } from "@packages/libs/redis/message.redis";
import { readMessage } from "@packages/libs/message-read";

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

const clientIdOf = (msg: BufferedMessage): string | undefined =>
    msg.clientMessageId?.trim() || undefined;

// The key the previous build wrote for a message that carried no client id. It
// is tried first, so a row written by an instance still on that build - or one
// already in the topic from before the id existed - is answered by the unique
// index exactly as it was before this change.
const legacyKey = (msg: BufferedMessage): string =>
    `legacy:${msg.senderId}:${msg.createdAt}`;

// What this build writes when the legacy key is already held by a *different*
// message: same sender, same millisecond, different content. Two byte-identical
// messages in one millisecond still share a key, which is the one case this
// cannot tell apart from a replay.
const contentKey = (msg: BufferedMessage): string =>
    `${legacyKey(msg)}:${createHash("sha256").update(msg.content).digest("hex")}`;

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

// What a failed store means for the batch, and the two answers point in
// opposite directions. An error about this message says the same thing on every
// redelivery, so the batch moves on and the message is dropped with a line. An
// error about the connection says nothing about the message at all, and dropping
// it is how a failover, a rolling deploy or a pool timeout silently deletes
// everything in flight - the reviewer measured three of three gone that way.
// Everything this does not recognise is treated as the second kind: retrying
// something the consumer does not understand costs latency, and dropping it
// costs the message.
const CONNECTION_CODES = new Set([
    "P1001", // can't reach the database server
    "P1002", // the database server timed out
    "P1003", // the database does not exist at that address
    "P1004", // no database server at that address
    "P1008", // the operation timed out
    "P1010", // access denied for that user
    "P1011", // TLS error
    "P1013", // the connection string is invalid
    "P1017", // the server closed the connection
    "P2024", // timed out fetching a connection from the pool
]);
const MESSAGE_CODES = new Set([
    "P2003", // a row this message points at does not exist, and never will
    "P2023", // this row's stored value cannot be read back as its type
]);
export type StoreFailure = "message" | "connection";
export const classifyStoreError = (error: unknown): StoreFailure => {
    const name = (error as { name?: unknown } | null)?.name;
    const code = (error as { code?: unknown } | null)?.code;
    // Thrown before any query runs: the client could not open a connection.
    if (name === "PrismaClientInitializationError") return "connection";
    // Thrown when the arguments do not fit the model: the message is the problem.
    if (name === "PrismaClientValidationError") return "message";
    // The door refusing a read shape it cannot answer (a partial compound key).
    // A caller bug rather than a message, but retrying it forever would stall the
    // partition behind a line that already says what is wrong.
    if (name === "MessageReadValidationError") return "message";
    if (typeof code === "string") {
        if (CONNECTION_CODES.has(code)) return "connection";
        if (MESSAGE_CODES.has(code)) return "message";
    }
    // A duplicate never reaches here: it is answered as a skip before this.
    return "connection";
};
// Two phases, because the fallback key has to do two jobs that pull in opposite
// directions: absorb an at-least-once redelivery of a message the previous build
// wrote, and separate two different messages one sender wrote in the same
// millisecond. The old key goes first. When the row under it holds the same
// content, this is a redelivery and it is skipped exactly as before; when it
// holds different content, this is a second message, and the content-suffixed
// key stores it. A replay of that suffixed key is answered by the index too.
const storeMessage = async (msg: BufferedMessage): Promise<boolean> => {
    const insert = (clientMessageId: string) =>
        prisma.message.create({
            data: {
                conversationId: msg.conversationId,
                senderId: msg.senderId,
                senderType: msg.senderType,
                content: msg.content,
                // Row 383: the same key the socket wrote the row under, so a
                // redelivery is answered by the unique index instead of stored
                // twice.
                clientMessageId,
                createdAt: new Date(msg.createdAt),
            },
        });

    const clientId = clientIdOf(msg);
    if (clientId) {
        try {
            await insert(clientId);
            return true;
        } catch (error) {
            // A real write failure (database down) must still redeliver, so only
            // a duplicate is swallowed.
            if (!isDuplicateKey(error)) throw error;
            return false;
        }
    }

    try {
        await insert(legacyKey(msg));
        return true;
    } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        // The legacy key is taken. Read the row it holds: the same content is the
        // redelivery this key exists to absorb, different content is a second
        // message in the same millisecond.
        const existing = await readMessage({
            where: {
                conversationId_clientMessageId: {
                    conversationId: msg.conversationId,
                    clientMessageId: legacyKey(msg),
                },
            },
        });
        if (existing?.content === msg.content) return false;
    }

    try {
        await insert(contentKey(msg));
        return true;
    } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        return false;
    }
};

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
                    // A throw here leaves eachBatch with the offset unresolved and
                    // the batch is redelivered, so the decision is which failure
                    // deserves that. Only an error about this message is dropped
                    // with a line; anything that might be about the connection -
                    // and anything unrecognised - is rethrown so Kafka retries it.
                    // Dropping on a connection failure loses every message in the
                    // batch, and a failover or a rolling deploy makes that
                    // routine rather than rare.
                    let storedHere: boolean;
                    try {
                        storedHere = await storeMessage(msg);
                    } catch (error) {
                        if (classifyStoreError(error) === "connection") throw error;
                        console.error(
                            `chat-message.consumer: could not store message ${msg.clientMessageId ?? "(no client id)"} ` +
                                `in conversation ${msg.conversationId} at ${msg.createdAt}; skipping it so the batch can continue:`,
                            error,
                        );
                        resolveOffset(offset);
                        continue;
                    }
                    if (!storedHere) {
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
                        const counted = await incrementUnseenCount(
                            receiverType,
                            msg.conversationId,
                            unseenMessageKey(msg.senderType, msg.senderId, msg.createdAt),
                        );
                        if (!counted) {
                            // Already logged with the key; the row is stored and
                            // this consumer has nothing to publish, so the batch
                            // moves on rather than wedging the partition.
                            console.error(
                                `chat-message.consumer: ${msg.conversationId} is missing the badge member for a message it stored`,
                            );
                        }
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

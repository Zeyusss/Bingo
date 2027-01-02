// The chat message writer.
//
// A dropped message is quiet and a stalled partition is loud, and until there is a
// lag reader neither is seen by a person: this consumer writes no job run, nothing
// reads Kafka's lag, and there is no metric client in the tree. So the drop path
// carries a breaker. N consecutive message-shaped drops with no successful store
// between them is not a bad message, it is a broken pipeline, and the next failure
// rethrows so the partition stalls - the failure Kafka already knows how to make
// loud. Because nothing pages on a stall, the trip also records a job run
// (chat_message_writer, Failed) on purpose: that is the one health surface a person
// already reads, and without it the breaker would turn a quiet drop into a silent
// stall.
//
// The rethrow is marked retriable, and that is what keeps the count. kafkajs
// restarts the consumer inside this process after its retry interval instead of the
// CRASH handler exiting, so this module's map - the count, the tripped flag and the
// rethrow count - is still there when it comes back. An unmarked error exits the
// process (the CRASH handler below), and every restart would begin at zero: the
// escape could never fire, a broken pipeline would redeliver the same batch for
// ever dropping three messages per cycle, and each cycle would look like a fresh
// start.
//
// The breaker must never make a stall permanent, so after a bounded number of
// rethrows of the same offset it gives up on that one message, records that it did,
// and lets the partition move again. The partition stays tripped when it does: the
// count keeps climbing and every message lost after the first trip gets its own
// record, until the store answers again and clears the state. That is deliberate -
// a give-up that started a fresh budget would lose the next three messages silently,
// and a person reading the records could not count what the breaker had let go.
//
// What the count does not survive is a real process restart - a deploy, an OOM, a
// crash. Those begin at zero, so a spiral interrupted by a deploy carries on and is
// only bounded again after three more trips. Making the count outlive the process
// is the next step if that window matters; it is not this patch.
import { screenMessage } from "@packages/chat-guard";
import {kafka, kafkaEnabled} from "@packages/libs/kafka";
import {createHash} from "crypto";
import prisma from "@packages/libs/prisma";
import { writeDeadLetter } from "./dead-letter";
import {Consumer, EachBatchPayload, KafkaMessage} from "kafkajs";
import { recordJobRun } from "@packages/libs/job-runs";
import { incrementUnseenCount, unseenMessageKey } from "@packages/libs/redis/message.redis";
import { readMessage } from "@packages/libs/message-read";
import { stampCaseForSellerMessage } from "./seller-message-case";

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
// The breaker's budget, per partition. Three is the smallest count that is not two
// coincidences and the largest that keeps the silent loss inside one batch: one drop
// is the case the classifier above exists for, two is still explainable as two bad
// rows, and a systematic fault reaches three inside the first batch it touches.
// Configurable so an operator can set 1 during an incident without a deploy.
const DROP_BREAKER_DEFAULT_LIMIT = 3;
// How many times the same offset may be rethrown before the breaker gives up on it.
// A message-shaped failure is deterministic, so an unbounded rethrow is a permanent
// stall; three rethrows outlast the time it takes a person to answer the page.
const DROP_BREAKER_RETHROWS = 3;
// How long kafkajs waits before restarting the consumer after a trip. The interval
// is ours to set because kafkajs's default is 300ms (src/retry/defaults.js,
// initialRetryTime), and at that pace a broken pipeline drops three messages every
// 300ms: a hot loop that loses messages faster than the process exit it replaces.
// A minute keeps the partition where it is long enough for a person to read the
// Failed run.
const DROP_BREAKER_RESTART_MS_DEFAULT = 60_000;

export const dropBreakerRestartMs = (
    raw: string | undefined = process.env.CHAT_DROP_BREAKER_RESTART_MS,
): number => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DROP_BREAKER_RESTART_MS_DEFAULT;
};

export const dropBreakerLimit = (
    raw: string | undefined = process.env.CHAT_DROP_BREAKER_N,
): number => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : DROP_BREAKER_DEFAULT_LIMIT;
};

// Per (topic, partition), in this process. Not per consumer: one count across
// partitions would let one partition's poison stall the healthy ones. Not per topic:
// the unit that stalls is the partition.
//
// The count stays with the process and dies with the assignment. It is not carried
// across a rebalance, and the code must not be read as if it were: a trip makes the
// consumer leave the group before its restart wait, so in a deployment with more
// than one replica the partition can come back on a process that has never seen it
// and the budget starts again there. Within one process the count is exact, which is
// what the records rely on; across replicas it is a bound per assignment, not a
// total.
type DropBreakerState = {
    // Messages dropped since the last successful store, not attempts: a redelivery
    // re-walks offsets this state has already counted.
    consecutiveDrops: number;
    // The highest offset counted so far. Offsets on a partition only move forward, so
    // anything at or below this is a redelivery of a message already in the count.
    // Exact to 2^53 messages, which no partition reaches.
    highestCountedOffset: number;
    firstDropOffset: string;
    lastDropOffset: string;
    errorName: string;
    errorCode: string;
    clientId?: string;
    conversationId?: string;
    createdAt?: string;
    // Attempts spent on the batch this stall is holding. Not keyed by offset: the
    // state is per partition, so this is only correct because a store clears the whole
    // state and a give-up resets this to zero for the next message.
    rethrowAttempts: number;
    tripped: boolean;
};

const dropBreakerState = new Map<string, DropBreakerState>();
const dropBreakerKey = (topic: string, partition: number) => `${topic}:${partition}`;

/** The store answered for this partition: whatever failed before was that message. */
const noteStoredMessage = (topic: string, partition: number): void => {
    dropBreakerState.delete(dropBreakerKey(topic, partition));
};

/**
 * Count one drop, and decide whether this is still a bad message or a broken
 * pipeline.
 *
 * Returns "dropped" while the count is inside the budget, so the caller resolves the
 * offset exactly as it did before. Past the budget it throws, which leaves eachBatch
 * with the offset unresolved and redelivers the batch; the connection path above is
 * untouched and still throws for the same reason.
 */
const noteDrop = async (input: {
    topic: string;
    partition: number;
    offset: string;
    message?: Partial<BufferedMessage>;
    /** The bytes as they arrived, for a message that could not be parsed at all. */
    raw?: string;
    errorName: string;
    errorCode: string;
    errorText: string;
}): Promise<"dropped"> => {
    // Keep a copy before the counters, so a crash between the two cannot lose the payload. The
    // write never throws: a copy that could not be written is logged and recorded as a Failed
    // run of its own job, because the drop path must not fail the batch for a bookkeeping miss.
    await writeDeadLetter({
        topic: input.topic,
        partition: input.partition,
        offset: input.offset,
        message: input.message ?? null,
        raw: input.raw,
        errorName: input.errorName,
        errorCode: input.errorCode,
        errorText: input.errorText,
    });
    const key = dropBreakerKey(input.topic, input.partition);
    const state: DropBreakerState = dropBreakerState.get(key) ?? {
        consecutiveDrops: 0,
        highestCountedOffset: -1,
        firstDropOffset: input.offset,
        lastDropOffset: input.offset,
        errorName: input.errorName,
        errorCode: input.errorCode,
        rethrowAttempts: 0,
        tripped: false,
    };
    // One number that means messages. Counting every call instead would add the
    // rethrow count to it, and the record would say the breaker had dropped four times
    // as many messages as it had - a number nobody could add up.
    const offsetNumber = Number(input.offset);
    if (!Number.isFinite(offsetNumber) || offsetNumber > state.highestCountedOffset) {
        if (Number.isFinite(offsetNumber)) state.highestCountedOffset = offsetNumber;
        state.consecutiveDrops += 1;
    }
    state.lastDropOffset = input.offset;
    state.errorName = input.errorName;
    state.errorCode = input.errorCode;
    state.clientId = input.message?.clientMessageId ?? state.clientId;
    state.conversationId = input.message?.conversationId ?? state.conversationId;
    state.createdAt = input.message?.createdAt ?? state.createdAt;
    dropBreakerState.set(key, state);

    if (state.consecutiveDrops <= dropBreakerLimit()) return "dropped";

    if (!state.tripped) {
        state.tripped = true;
        console.error(
            `[chat-drop-breaker] tripped topic=${input.topic} partition=${input.partition} ` +
                `consecutive=${state.consecutiveDrops} offsets=${state.firstDropOffset}-${state.lastDropOffset} ` +
                `client=${state.clientId ?? "(none)"} conversation=${state.conversationId ?? "(none)"} ` +
                `createdAt=${state.createdAt ?? "(none)"} error=${input.errorName} code=${input.errorCode} ` +
                `action=rethrowing-not-dropping`,
        );
        // The one surface a person reads today. It never throws: recordJobRun keeps
        // its own failures and falls back to an audit row.
        await recordJobRun("chat_message_writer", {
            status: "Failed",
            startedAt: new Date().toISOString(),
            durationMs: 0,
            error: `${input.errorName}${input.errorCode === "none" ? "" : ` (${input.errorCode})`}: ${input.errorText}`,
            details: {
                topic: input.topic,
                partition: input.partition,
                firstOffset: state.firstDropOffset,
                lastOffset: state.lastDropOffset,
                consecutiveDrops: state.consecutiveDrops,
                errorName: input.errorName,
                errorCode: input.errorCode,
                clientId: state.clientId ?? null,
                conversationId: state.conversationId ?? null,
                createdAt: state.createdAt ?? null,
            },
        });
    }

    state.rethrowAttempts += 1;
    if (state.rethrowAttempts >= DROP_BREAKER_RETHROWS) {
        // A deterministic failure would be redelivered for ever. Give up on this one
        // message loudly and let the partition move, but leave the partition tripped:
        // the count keeps climbing, so every message lost after the first trip is
        // recorded instead of the next three going quiet. A successful store is what
        // clears the state and starts a fresh budget.
        console.error(
            `[chat-drop-breaker] gave-up topic=${input.topic} partition=${input.partition} offset=${input.offset} ` +
                `rethrows=${state.rethrowAttempts} consecutive=${state.consecutiveDrops} ` +
                `client=${state.clientId ?? "(none)"} conversation=${state.conversationId ?? "(none)"} ` +
                `error=${input.errorName} action=dropping-this-one`,
        );
        // The trace that says the partition moved again, and on which message it was
        // told to move. Awaited before the offset resolves, so a reader never sees the
        // move without the record; one of these per message lost after the first trip,
        // which is what lets a person add the records up.
        await recordJobRun("chat_message_writer", {
            status: "Failed",
            startedAt: new Date().toISOString(),
            durationMs: 0,
            error: `gave up on offset ${input.offset} after ${state.rethrowAttempts} rethrows (${input.errorName}); the message was dropped and the partition moved on`,
            details: {
                topic: input.topic,
                partition: input.partition,
                offset: input.offset,
                firstOffset: state.firstDropOffset,
                lastOffset: state.lastDropOffset,
                consecutiveDrops: state.consecutiveDrops,
                rethrows: state.rethrowAttempts,
                errorName: input.errorName,
                errorCode: input.errorCode,
                clientId: state.clientId ?? null,
                conversationId: state.conversationId ?? null,
                createdAt: state.createdAt ?? null,
                gaveUp: true,
            },
        });
        state.rethrowAttempts = 0;
        return "dropped";
    }

    // retriable, with an interval of our own: the header says why both matter. The
    // plain Error this used to throw read as non-retriable to kafkajs, so the CRASH
    // handler exited the process and took the count with it.
    //
    // kafkajs reads both fields off the thrown error, not off our consumer config:
    // `const retryTime = e.retryTime || (retry && retry.initialRetryTime) ||
    // initialRetryTime`, and `isErrorRetriable = e.name ===
    // 'KafkaJSNumberOfRetriesExceeded' || getOriginalCause(e).retriable === true`, both
    // in kafkajs src/consumer/index.js (2.2.4, pinned exactly for this reason). Re-read
    // on upgrade: if a release stops reading them, the fallback is the 300ms default
    // and nothing in our tests fails.
    throw Object.assign(
        new Error(
            `chat-message.consumer: ${state.consecutiveDrops} consecutive messages could not be stored on ${key}; ` +
                `the last was offset ${input.offset} (${input.errorName}). The partition is stalled on purpose.`,
        ),
        {
            code: "CHAT_DROP_BREAKER_TRIPPED",
            retriable: true,
            retryTime: dropBreakerRestartMs(),
        },
    );
};

// Two phases, because the fallback key has to do two jobs that pull in opposite
// directions: absorb an at-least-once redelivery of a message the previous build
// wrote, and separate two different messages one sender wrote in the same
// millisecond. The old key goes first. When the row under it holds the same
// content, this is a redelivery and it is skipped exactly as before; when it
// holds different content, this is a second message, and the content-suffixed
// key stores it. A replay of that suffixed key is answered by the index too.
const storeMessage = async (msg: BufferedMessage): Promise<"stored" | "duplicate" | "refused"> => {
    // The second wall. The socket refuses a blocked message before it becomes a row, but this
    // consumer is also fed from the bus by anything else that publishes chat.new_message, and the
    // guarantee the collection needs is about every writer rather than about one code path. A
    // refused message is not stored: there is nothing to hide, delete or filter out later.
    const verdict = screenMessage(String(msg.content ?? ""));
    if (!verdict.allowed) {
      console.warn(
        `chat guard: refused a message from the bus for ${verdict.ruleId} (${verdict.rulesetVersion}) in conversation ${msg.conversationId}`,
      );
      return "refused";
    }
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
            return "stored";
        } catch (error) {
            // A real write failure (database down) must still redeliver, so only
            // a duplicate is swallowed.
            if (!isDuplicateKey(error)) throw error;
            return "duplicate";
        }
    }

    try {
        await insert(legacyKey(msg));
        return "stored";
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
        if (existing?.content === msg.content) return "duplicate";
    }

    try {
        await insert(contentKey(msg));
        return "stored";
    } catch (error) {
        if (!isDuplicateKey(error)) throw error;
        return "duplicate";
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
            // The breaker's unit: one batch is one partition. The count lives in this
            // process, so a rebalance can hand the partition to a replica that has no
            // count for it - see the note on the map above.
            const topic = batch.topic;
            const partition = batch.partition;

            for (const message of batch.messages as KafkaMessage[]) {
                if (!message.value) {
                    resolveOffset(message.offset);
                    continue;
                }
                try {
                    const parsed = JSON.parse(message.value.toString());
                    if (!isValidMessage(parsed)) {
                        console.error("chat-message.consumer: dropping malformed message", parsed);
                        await noteDrop({
                            topic,
                            partition,
                            offset: message.offset,
                            message: parsed as Partial<BufferedMessage>,
                            errorName: "MalformedMessage",
                            errorCode: "none",
                            errorText: "the message does not carry conversationId, senderId, senderType and content",
                        });
                        resolveOffset(message.offset);
                        continue;
                    }
                    valid.push({ msg: parsed, offset: message.offset });
                } catch (error) {
                    console.error("Failed to parse kafka message:", error);
                    await noteDrop({
                        topic,
                        partition,
                        offset: message.offset,
                        raw: message.value.toString("utf8"),
                        errorName: (error as any)?.name ?? "UnparseableMessage",
                        errorCode: String((error as any)?.code ?? "none"),
                        errorText: String((error as any)?.message ?? error),
                    });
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
                    let outcome: "stored" | "duplicate" | "refused";
                    try {
                        outcome = await storeMessage(msg);
                    } catch (error) {
                        if (classifyStoreError(error) === "connection") throw error;
                        console.error(
                            `chat-message.consumer: could not store message ${msg.clientMessageId ?? "(no client id)"} ` +
                                `in conversation ${msg.conversationId} at ${msg.createdAt}; skipping it so the batch can continue:`,
                            error,
                        );
                        await noteDrop({
                            topic,
                            partition,
                            offset,
                            message: msg,
                            errorName: (error as any)?.name ?? "Unknown",
                            errorCode: String((error as any)?.code ?? "none"),
                            errorText: String((error as any)?.message ?? error),
                        });
                        resolveOffset(offset);
                        continue;
                    }
                    // A message the guard refused was never stored and is not a duplicate: it has
                    // no row to find, and saying "already stored" would send the next reader looking
                    // for one. The guard logged the rule when it refused.
                    if (outcome === "refused") {
                        resolveOffset(offset);
                        continue;
                    }
                    // The store answered, stored or already stored: whatever failed
                    // before was that message and the count starts again.
                    noteStoredMessage(topic, partition);
                    if (outcome === "duplicate") {
                        console.log(`chat-message.consumer: message already stored in ${msg.conversationId}, skipping`);
                    }

                    resolveOffset(offset);

                    // The seller wrote, and the buyer's case can be told so
                    // without saying the seller answered. Only the row this
                    // consumer wrote itself is stamped here: the socket stamps
                    // the row it writes, so each message is stamped once by
                    // whoever stored it, and a message that arrived from an
                    // instance still on the old build is this consumer's to
                    // stamp. The offset is already resolved, and the stamp never
                    // throws - a case it could not name is not a lost message.
                    if (outcome === "stored" && msg.senderType === "seller") {
                        await stampCaseForSellerMessage(prisma, {
                            conversationId: msg.conversationId,
                            sellerId: msg.senderId,
                            now: new Date(msg.createdAt),
                        });
                    }

                    // A row this consumer did not write was written by the
                    // socket that sent it, which counted the badge already -
                    // and that member may have been read and cleared since. The
                    // old code counted it again here, which resurrected a badge
                    // for a message the reader had already seen. So the count
                    // happens only for a row this consumer stored itself.
                    if (outcome !== "stored") continue;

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

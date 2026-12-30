import * as dotenv from "dotenv";
import { assertPrismaClientMatchesSchema } from "@packages/libs/prisma/client-schema-stamp";

import { requireEnv } from "@packages/libs/validation/requireEnv";
dotenv.config();
requireEnv("DATABASE_URL", "INTERNAL_SERVICE_TOKEN");

// The boot refuses on a client older than prisma/schema.prisma rather than serving until the first
// write that names a new field and reporting it as an unknown argument (see client-schema-stamp.ts).
assertPrismaClientMatchesSchema();


import { kafka, kafkaEnabled } from "@packages/libs/kafka";
import { installGracefulShutdown } from "@packages/libs/lifecycle";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { ANALYTICS_ORIGIN_FIELD } from "@packages/utils/user-analytics-actions";
import {
  RECORDED_ACTIONS,
  isIgnoredAction,
  isRecordedAction,
} from "@packages/utils/beacon-actions";
import {
  updateUserAnalytics,
  updateShopAnalytics,
  countsAsShopTraffic,
} from "./services/analytics.service";

const consumer = kafka.consumer({ groupId: "user-events-group" });
// The admin loggers page reads this stream. A console line is not a place anyone
// looks, and the drift this reports is a number nobody would otherwise see.
const logger = createLogger("kafka-service");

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

// Four attempts on the 3-second tick: three waits, about nine seconds plus the
// writes' own time. That is long enough to ride out a store restart or a burst of
// write conflicts and no longer, because every pass the event is retried is a pass
// the partition behind it waits. A failure that outlasts this is not transient and
// belongs in the dead-letter topic; what the cap costs is said in the log line.
const MAX_WRITE_ATTEMPTS = 4;

// Why a write or a park failed, as text an operator can triage with (row 679). Two
// rules, one property.
//
// The drop line is one greppable console line with 200 characters, so it gets the
// first line of the message that has anything in it. Prisma's messages start with a
// newline, so a first-line rule reports "no message (P2002)" - eighteen bytes about
// the failure instead of the line that names it.
//
// The parked record outlives the log line and has 900, so it keeps the whole message
// with its lines collapsed to one. For a Prisma failure the line that says what went
// wrong ("Unique constraint failed on the constraint: `shopId_userId`") is the last
// one, and the record is read days later by someone who was not there.
//
// In both, the driver's code goes on after the trim. A Prisma message says what
// happened and nothing about whether it can be retried - P2034 is a write conflict
// worth another pass, P2025 a row that is not there, P2002 a duplicate - and row 643
// counts these by reason, so the code is what makes that count mean anything.
// Appending it after the trim is what keeps it from being the part that was cut off,
// and nothing is invented for an error that carries no code.
const messageLines = (error: unknown): string[] =>
  String((error as any)?.message ?? error)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

const capped = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}...` : text;

const withCode = (text: string, error: unknown): string => {
  const code = (error as any)?.code;
  return typeof code === "string" && code ? `${text} (${code})` : text;
};

const describe = (error: unknown): string =>
  withCode(capped(messageLines(error)[0] ?? "no message", 200), error);

// Where an event that cannot be processed is kept, so it is findable afterwards
// and not only counted (row 575). The batch retries a failed write; past the bound
// it used to log the event and commit past it, which is a named loss but still a
// loss. The event is written here first, and only then is its offset committed
// past - so the payload, its origin and the reason it failed all survive, and a
// person can read the topic and decide whether to replay it.
//
// A Kafka topic rather than a collection: the whole point of the park is the case
// where the database is the thing that is failing, and parking in the database
// would fail with it. The topic is created on the first park if it is missing,
// because a dead-letter path that needs an undocumented manual step is a path that
// is not there on the day it is needed.
const DEAD_LETTER_TOPIC =
  process.env.KAFKA_DEAD_LETTER_TOPIC || "users-events-dead-letter";

type DeadLetterProducer = ReturnType<typeof kafka.producer>;

let deadLetterProducer: DeadLetterProducer | null = null;
let deadLetterConnected: Promise<void> | null = null;

const producer = () => {
  if (!deadLetterProducer) deadLetterProducer = kafka.producer();
  return deadLetterProducer;
};

const connectDeadLetterProducer = async () => {
  if (!deadLetterConnected) {
    deadLetterConnected = producer()
      .connect()
      .catch((error) => {
        // A failed connect is not remembered: the next park tries again.
        deadLetterConnected = null;
        throw error;
      });
  }
  return deadLetterConnected;
};

let deadLetterTopicExists = false;

// How long a parked event is kept: thirty days. Long enough that an incident is
// still readable after the weekend it was found on, short enough that the topic
// does not quietly become a second store of buyer events.
const DEAD_LETTER_RETENTION_MS = 2592000000;

// `cleanup.policy=delete`, which is the opposite of what a topic keyed by an id
// would want, and deliberate. Every record here is written with a null key, so
// compaction would keep one record per key - that is, the newest park alone - and
// the earlier parks of the same event are exactly what a reader needs to see. The
// broker deduplicates nothing here; the duplicate parks are the history.
//
// Kafka applies topic configs when it creates a topic and ignores them for one that
// already exists, and the catch below treats "already exists" as the ordinary
// case. So an environment where the topic predates these settings keeps whatever
// retention it was created with until someone alters it on the broker. DEPLOY.md
// section 5b has the command, and it is a deployment step, not something this
// service can do: it only ever creates.
const DEAD_LETTER_TOPIC_CONFIGS = [
  { name: "retention.ms", value: String(DEAD_LETTER_RETENTION_MS) },
  { name: "cleanup.policy", value: "delete" },
];

const createDeadLetterTopic = async () => {
  if (deadLetterTopicExists) return;
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.createTopics({
      topics: [
        {
          topic: DEAD_LETTER_TOPIC,
          numPartitions: 1,
          configEntries: DEAD_LETTER_TOPIC_CONFIGS,
        },
      ],
      waitForLeaders: true,
    });
  } catch (error) {
    // Already there is the ordinary case from the second park onwards, and the
    // settings above did not apply to it - see the comment on
    // DEAD_LETTER_TOPIC_CONFIGS.
    if (!/already exists/i.test(String((error as any)?.message ?? error))) throw error;
  } finally {
    await admin.disconnect();
  }
  deadLetterTopicExists = true;
};

const reasonFrom = (error: unknown): string =>
  withCode(capped(messageLines(error).join(" ") || "no message", 900), error);

// What a replay of this topic has to respect, written for whoever writes the first
// one. Nothing reads the topic today - main.ts is the only file in the repo that
// names it and there is no replay tool - so it is a forensic record, and these two
// rules are what keep it safe to use as one later.
//
//   1. Replay one copy per origin triple (topic, partition, offset), not one per
//      record. Two parks of the same event carry byte-identical values and the same
//      x-origin-* headers; they differ only in x-attempts and x-failed-at. The
//      duplicates are the history of the failure, not two events.
//   2. Apply each partition in ascending offset order. An add_to_cart and a
//      remove_from_cart for one product are state changes: replayed out of order
//      they land the wrong state, even though each one on its own is idempotent.
//
// Rule 1 is not tidiness. The merge behind these events dedupes views, carts and
// wishlists, but its purchase branch appends whenever the entry says
// source: "order" and checks nothing against an existing entry (row 576), so a
// double replay does not apply a view twice - it puts two purchases in the buyer's
// history, and the recommendations are built from that array.
//
// Writes one event to the dead-letter topic. Throws if it could not be parked -
// the caller then falls through to the drop line and commits past the event, so a
// broken dead-letter path costs that event (named, with its offset) and never the
// partition.
export const parkEvent = async (
  queued: QueuedEvent,
  attempts: number,
  reason: string,
): Promise<void> => {
  await connectDeadLetterProducer();
  const message = {
    key: null,
    // The payload as it arrived, so a replay does not have to reconstruct it.
    value: JSON.stringify(queued.event ?? null),
    headers: {
      "x-origin-topic": queued.topic,
      "x-origin-partition": String(queued.partition),
      "x-origin-offset": queued.offset,
      "x-attempts": String(attempts),
      "x-failed-at": new Date().toISOString(),
      "x-reason": reason,
    },
  };
  try {
    await producer().send({ topic: DEAD_LETTER_TOPIC, messages: [message] });
  } catch (error) {
    // The topic does not exist yet on a fresh deployment. Create it and send
    // once more; anything else is a real failure to park.
    const notFound = /UNKNOWN_TOPIC_OR_PARTITION|unknown topic|does not exist/i.test(
      String((error as any)?.message ?? error),
    );
    if (!notFound) throw error;
    await createDeadLetterTopic();
    await producer().send({ topic: DEAD_LETTER_TOPIC, messages: [message] });
  }
};

// A record the broker refuses to park (RECORD_TOO_LARGE, say) is handled like any
// other park failure: parkEvent throws, the batch falls through to the drop line
// with the offset in it and commits past, so a record that can never be parked
// cannot hold its partition. Nothing on this topic comes near a broker's record
// limit today (the storefront beacon caps every field at 200 characters,
// apps/product-service/src/controllers/track.ts, and the order service writes
// purchases straight to the database), and a second producer that could would want
// to park a bounded substitute - a null value with the origin headers kept, plus
// x-value-bytes and a hash - so the record is named in the topic and not only in a log.
const eventQueue: QueuedEvent[] = [];

// The batch currently being written, if any. A drain joins it rather than
// returning at once: a batch mid-write is exactly what a shutdown has to wait
// for, and an early return there made onDrained's processQueue() a no-op in the
// one case it exists for, while disconnect raced the commit.
let inFlight: Promise<void> | null = null;

// Row 878. The vocabulary is the beacon's own list (packages/utils/beacon-actions.ts)
// minus the shop visit, which the branch below handles. It used to be a second
// literal written by hand, and the two drifted: the beacon accepted
// update_cart_quantity, the storefront posts it on every quantity change, and this
// list had no entry for it - so the event was dropped in silence.
//
// "purchase" is still not a beacon action: the order service records a purchase when
// an order completes, so this consumer has nothing to add for one.
export const validActions: string[] = RECORDED_ACTIONS.filter(
  (action) => action !== "shop_visit",
);

// One event's writes, as the batch retries them. Both handlers throw now
// (analytics.service.ts, row 137): they used to catch their own errors and
// return, so this batch could not tell a stored event from a lost one.
const applyEvent = async (event: any) => {
  if (event.action === "shop_visit") {
    await updateShopAnalytics(event);
    return;
  }
  if (!event.action) return;
  if (!isRecordedAction(event.action)) {
    // Row 878. The beacon accepts an action this consumer has no rule for, and this
    // used to be a bare return: the event was accepted at the door, produced to the
    // topic, committed past and never written, with nothing anywhere to say so. An
    // action on the beacon's deliberate no-op list is that decision and stays quiet;
    // anything else is drift between the two lists, and one line names it so the next
    // beacon action cannot go silent.
    if (!isIgnoredAction(event.action)) {
      console.warn(
        "[kafka-service] the beacon accepts the action %s and this consumer has no rule for it, so nothing was recorded for that event (row 878):",
        String(event.action).replace(/[\r\n]+/g, " "),
        event,
      );
    }
    return;
  }
  await updateUserAnalytics(event);
  // A product view is shop traffic as well as product traffic (row 860): the
  // beacon carries the shopId and this branch used to drop it, so a shop whose
  // buyers never opened the shop's own page counted no visitor at all. The visitor
  // row decides the count, so the same buyer's twenty views are one increment.
  if (countsAsShopTraffic(event)) await updateShopAnalytics(event);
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
  // Events this batch gives up on. Their offsets move past them in the commit at
  // the end of the batch, which is the moment the loss becomes permanent, so the
  // line that names them is written there and not here.
  const dropped: { q: QueuedEvent; reason: string; parkError: string }[] = [];
  // Events this batch gave up on and wrote to the dead-letter topic. With `dropped`
  // they are the events whose analytics are low for good, which is what the count
  // below reports.
  let parked = 0;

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
        // The bound is spent. Park it before the offset moves: an event that is
        // in neither the store nor the dead letter is the loss this row is about.
        // If the park itself fails there is nowhere left to put the event, and the
        // partition must not wait on it: the offset moves and the drop line below
        // names it, so a person can act on the offset. Never an unbounded hold.
        commitUpTo.set(key, {
          topic: q.topic,
          partition: q.partition,
          offset: BigInt(q.offset),
        });
        try {
          await parkEvent(q, attempts, reasonFrom(error));
          parked += 1;
          console.error(
            `[kafka-service] parked ${key}@${q.offset} in ${DEAD_LETTER_TOPIC} after ${attempts} failed writes; its offset is committed past and the event can be read from that topic:`,
            error,
          );
        } catch (parkError) {
          dropped.push({
            q: { ...q, attempts },
            reason: describe(error),
            parkError: describe(parkError),
          });
          console.error(
            `[kafka-service] ${key}@${q.offset} could not be written after ${attempts} attempts and could not be parked in ${DEAD_LETTER_TOPIC}; dropping it and committing past:`,
            parkError,
          );
        }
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

    // One line per event this batch dropped, written only now: until the commit
    // returns the event is still inside the batch and could still be written, and
    // the commit is what makes the loss permanent. The offset is the whole point -
    // a console.error without it leaves the record real and unfindable, while with
    // it a person can replay from that offset by hand.
    //
    // A log line must never be able to affect the batch, or be mistaken for a commit
    // failure: the commit above has already succeeded, and a throw here would reach
    // the catch below and print "Error committing" for a commit that worked, losing
    // every remaining drop line with it. Swallowed rather than moved after the
    // commit, where a throw would reject a run whose offsets are already committed.
    try {
      for (const { q, reason, parkError } of dropped) {
        // The newest offset this commit covers; the commit value is this plus one.
        const committed = commitUpTo.get(`${q.topic}:${q.partition}`);
        // A dropped event is always the newest offset its partition's commit was set
        // to in this batch, so `covered` is true today. If a later change broke that,
        // the line must still print - it is the record of a loss and a guard that
        // suppressed it would lose the loss as well - but it must not claim a commit
        // that did not cover the record, so it says so instead.
        const covered = !!committed && BigInt(q.offset) <= committed.offset;
        if (!covered) {
          console.error(
            `[kafka-service] dropped ${q.topic}:${q.partition}@${q.offset}: its write failed and no ` +
              `commit in this batch is known to cover it; check the partition's committed offset ` +
              `before replaying. origin=${q.topic}/${q.partition}/${q.offset} ` +
              `action=${(q.event as any)?.action ?? "none"} productId=${(q.event as any)?.productId ?? "none"} ` +
              `userId=${(q.event as any)?.userId ?? "none"} attempts=${q.attempts} park-error=${parkError} reason=${reason}`,
          );
          continue;
        }
        console.error(
          `[kafka-service] dropped ${q.topic}:${q.partition}@${q.offset}: its write failed and ` +
            `${q.topic}:${q.partition}@${committed!.offset} is committed past it, so this record will ` +
            `not be redelivered. origin=${q.topic}/${q.partition}/${q.offset} ` +
            `action=${(q.event as any)?.action ?? "none"} productId=${(q.event as any)?.productId ?? "none"} ` +
            `userId=${(q.event as any)?.userId ?? "none"} attempts=${q.attempts} park-error=${parkError} reason=${reason}`,
        );
      }
    } catch {
      // Nothing to do: the record of the drop is the thing that failed.
    }

    // How much this batch could not record, once, with an amount. Row 638: a failed
    // write used to be one console line per event, which nobody reads and which
    // leaves no way to know how much drifted; this is the count that says it. It is
    // written after the commit because that is when the loss becomes permanent, and
    // in its own try/catch for the same reason the drop lines have one: a log call
    // must not be able to reach the commit catch and print a false commit failure.
    //
    // Retried events are not counted here. They are still in the queue and will be
    // written, parked or dropped on a later pass, and counting them now would report
    // a loss that has not happened.
    const notRecorded = parked + dropped.length;
    if (notRecorded > 0) {
      try {
        await logger.error(
          `[kafka-service] ${notRecorded} of ${queued.length} user events in this batch were not recorded: ` +
            `${parked} parked in ${DEAD_LETTER_TOPIC} (replayable from there), ` +
            `${dropped.length} dropped with no park (named in the drop lines above). ` +
            `The analytics for them are low by ${notRecorded} until those records are replayed.`,
        );
      } catch {
        // Nothing to do: the count is the report, and the offsets are already committed.
      }
    }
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
  // Row 643: the record's own identity, carried onto the event so the merge can
  // tell this record delivered again from a buyer's second look at the same
  // product. It is set here rather than read off the payload, so a producer cannot
  // choose it. A record is redelivered after a failed commit; a record retried
  // inside the batch reuses its QueuedEvent and keeps the same string.
  event[ANALYTICS_ORIGIN_FIELD] = `${topic}:${partition}:${message.offset}`;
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
    if (deadLetterProducer) await deadLetterProducer.disconnect();
    await consumer.disconnect();
  },
});

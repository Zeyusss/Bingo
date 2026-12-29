import type { Prisma } from "@prisma/client";
// The one writer of an order's state.
//
// Every place that moves `orders.status` or `orders.deliveryStatus` goes through
// here - 22 of them at the time this was written, enumerated in the PR that added
// it - so that two things happen in one transaction or neither does: a row is
// appended to `order_events` saying what happened, and the order's columns move
// under a `stateVersion` claim.
//
// What this does NOT do is decide what the columns become. The caller still names
// its projection, exactly as its `updateMany` did before, and this writes that
// projection. The reason is the one thing that would make an event chain worse
// than the field it replaces: if this function recomputed the columns from the log
// at write time, a mistake in the fold (packages/utils/order-state.ts) would
// silently rewrite an order's state on every path at once, and the mistake would
// look like the code working. Here the fold is checked instead of trusted: the
// nightly replay (scripts/order-events-replay.ts) folds every order's log and
// compares it with the columns, and a disagreement is a named row rather than a
// quiet change of behaviour. Cut 2 turns the fold into the writer, once it has
// been green on real data.
//
// Two properties this keeps from the writes it replaces:
//
//   - The claim is the same claim. A caller that passed `where: { id, status }`
//     still passes it, so a writer that lost a race still loses it and still sees
//     count 0 - the branches built on that (release the stock, skip the row, tell
//     the buyer) are untouched.
//   - The event is only appended when the claim matched. A row in `order_events`
//     therefore cannot describe a transition that did not happen, which is what
//     makes the log safe to read as the record.
//
// A caller must hand over a transaction client. `withOrderEvent` opens one when the
// call site has none; a call site that has one passes it, so its own writes and the
// event commit together.

import {
  applyOrderEvent,
  EMPTY_ORDER_STATE,
  foldLogState,
  logSilentFields,
  readOrderStateProjection,
  readOrderStateProjectionCarryingNoMark,
  withColumnRefundedMinor,
} from "@packages/utils/order-state";
import type {
  DeterminedOrderStateFields,
  OrderEventActor,
  OrderEventKind,
  OrderStateFields,
} from "@packages/utils/order-state";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { unset } from "@packages/libs/mongo/unset";
import { readOrderLog } from "./order-log-rows";
import type { PrismaClient } from "@prisma/client";

export type OrderEventInput = {
  orderId: string;
  kind: OrderEventKind;
  actorType: OrderEventActor;
  /** Who did it, when a person did: a user id, a seller id, an admin id. */
  actorId?: string | null;
  /**
   * What makes this append idempotent, beyond the order and the kind: the
   * provider's event id, the route's own token, the job pass that made it. A
   * redelivered webhook finds its row and moves nothing, which is what the
   * conditional update it replaced answered with count 0.
   */
  discriminator: string;
  /**
   * Set when the discriminator names a transition and the key must carry the position the fact is
   * recorded at. The writer appends `:v<the row's stateVersion>` to the discriminator, read inside
   * the transaction that writes - so the number in the key is the row's, not the caller's. A caller
   * that positioned its own discriminator from the row it read put a fact about its read into the
   * key: a read at `v1` overtaken by a cancel-and-revert cycle still at `v5` appended
   * `from:Paid:v1` on a row that was never at `v1`.
   */
  position?: "rowVersion";
  at?: Date;
  /** The facts: amounts in minor units, a promised date, an outcome, a reason. */
  data?: Record<string, unknown> | null;
};

export type OrderProjectionWrite = {
  /** The claim. Same shape the call site's own updateMany used. */
  where: Record<string, any>;
  /** What the columns become. Same shape the call site's own updateMany used. */
  data: Record<string, any>;
};

export type RecordOrderEventResult = { count: number; seq: number | null };

/**
 * The event kind for a delivery step the seller or the admin moved an order to.
 *
 * Throws on a status this file does not know rather than writing an event that
 * says nothing: the route validates the step against the five it accepts before
 * it gets here, so an unknown value is a caller defect, not a buyer's.
 */
export const deliveryStepEventKind = (deliveryStatus: string): OrderEventKind => {
  switch (deliveryStatus) {
    case "Ordered":
      return "ordered";
    case "Packed":
      return "packed";
    case "Shipped":
      return "shipped";
    case "Out for Delivery":
      return "out_for_delivery";
    case "Delivered":
      return "delivered";
    default:
      throw new Error(`No order event for delivery status ${deliveryStatus}`);
  }
};

export const orderEventKey = (event: {
  kind: string;
  orderId: string;
  discriminator: string;
}): string => `${event.kind}:${event.orderId}:${event.discriminator}`;

/**
 * The event as it will be keyed: an event that asks to be positioned takes the row's version into
 * its discriminator, and every other event is keyed exactly as its caller wrote it.
 *
 * The version comes from the row read inside the transaction that writes it, never from the caller.
 */
const positionedEvent = <T extends { discriminator: string; position?: "rowVersion" }>(
  event: T,
  row: { stateVersion?: number | null } | null | undefined,
): T =>
  event.position === "rowVersion"
    ? { ...event, discriminator: positionedDiscriminator(event.discriminator, row?.stateVersion) }
    : event;

/**
 * A discriminator that names the position the fact was recorded at, not only the
 * state it moved from.
 *
 * `from:<status>` is not the identity of a fact. Two transitions of the same kind
 * from the same state are two different facts, and a key built from the state alone
 * makes the second one look like a retry of the first: the courtesy read in
 * `recordOrderEvent` finds the earlier row and returns count 0, so the columns never
 * move and the fact is dropped. It is reachable through this chain's own undo - a
 * cancellation reverted to the state it was claimed from, then cancelled again - and
 * a dropped fact leaves no drift, so the nightly replay cannot see it.
 *
 * The position is `orders.stateVersion`, which is the order's place in its own log:
 * `recordOrderEvent` increments it in the same `updateMany` as the projection data, so
 * a write that moves the columns and a write that moves the version cannot come apart,
 * and the event's `seq` is that value after the write. It only ever increments.
 *
 * A row that predates the column reads as `0`, not `undefined`: Prisma does apply the
 * schema default on read, measured through the generated client - a full `findUnique`
 * and a `select` both answer `0` for an absent field and for an explicit BSON null, and
 * never `undefined`. So `0` is a real state and it means position 0: an order with no
 * events behind it. The `?? 0` below is for a caller that has no version in hand, and it
 * is written at the call site's value, never left to the template string.
 *
 * Everything else is checked rather than trusted. A value that is present but not a
 * finite non-negative integer is a caller defect, and keying on it would put
 * "vundefined" or "vNaN" into every key at every position - the same collision this
 * function exists to remove, wearing a number, and nothing downstream reads a key, so
 * it would never surface. That case throws.
 */
export const positionedDiscriminator = (discriminator: string, stateVersion: unknown): string => {
  if (stateVersion === undefined || stateVersion === null) return `${discriminator}:v0`;
  if (
    typeof stateVersion !== "number" ||
    !Number.isInteger(stateVersion) ||
    stateVersion < 0
  ) {
    throw new Error(
      `order event key ${discriminator} needs the order's stateVersion, got ${String(stateVersion)}`,
    );
  }
  return `${discriminator}:v${stateVersion}`;
};

/**
 * The model this writer is about to reach for, or a sentence that says which one
 * the fake is missing.
 *
 * Every spec that drives a path through this writer hands it a prisma double, and
 * a double written before `order_events` existed answers `Cannot read properties
 * of undefined (reading 'findUnique')` from three frames deep - which reads like a
 * behaviour change in the code under test, and cost sixteen suites a CI run. Naming
 * the model and the caller turns it into what it is: the fake is missing a model.
 */
const callerFrame = (): string => {
  const frame = (new Error().stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("at ") && !line.includes("order-events."));
  return frame ?? "(caller unknown)";
};

const modelOf = (db: any, name: "orders" | "order_events"): any => {
  const model = db?.[name];
  if (!model || typeof model !== "object") {
    throw new Error(
      `order-events: the prisma client handed to this writer has no "${name}" model, so the double in this test is missing it - add ${name} to the fake. Called from ${callerFrame()}`,
    );
  }
  return model;
};

/**
 * The fields an order's own log folds to, with the record of which fields the log named, or null
 * when the order has no events.
 *
 * Read in two cases. The first is a snapshot this build cannot read: a snapshot that gained a
 * field, or lost one, is not evidence about the order, and folding from the identity instead would
 * stamp a one-event state at the row's own version - which every reader would then accept, showing
 * a page the creation event instead of the history. The second is a heal, where the snapshot is by
 * definition behind the log: see `foldBase`.
 *
 * A row with no events has no history to lose, so the identity is the whole log there.
 */
const foldLogFields = async (
  db: any,
  orderId: string,
): Promise<{ fields: OrderStateFields; determined: DeterminedOrderStateFields } | null> => {
  const events = await readOrderLog(db, orderId);
  return foldLogState(events as Parameters<typeof foldLogState>[0]);
};

/**
 * The state a write folds from.
 *
 * Three answers, and the middle one is the defect this exists to close:
 *
 * - A heal folds the LOG, because a heal is the one write whose row is behind its log by
 *   definition - the log runs past the version, which is why the heal exists at all. Folding the
 *   row's own snapshot there folds the stale state forward and stamps it at the log's head, and
 *   the stamp is then the row's version: every reader accepts it, and a page shows Pending and
 *   unpaid for an order whose log says it was paid and delivered. The replay's `projection-stale`
 *   arm cannot fire on that row any more either, because the stamp no longer disagrees.
 * - A heal also CARRIES the fields the log never named from the snapshot, which is the other way
 *   to be wrong: an old log does not know about a problem, a case or a refund a later column
 *   recorded, and dropping them would make the row stop saying something true. `logSilentFields`
 *   is the distinction, and it is the same one the replay draws between `log-silent` and
 *   `projection-disagrees`.
 * - Otherwise the snapshot stands when it is readable, and the log is folded when it is not -
 *   which is what this writer did before, unchanged.
 */
const foldBase = async (
  db: any,
  orderId: string,
  readable: OrderStateFields | null,
  heals: boolean,
  hasHistory: boolean,
): Promise<OrderStateFields> => {
  if (heals) {
    const folded = await foldLogFields(db, orderId);
    if (!folded) return readable ?? EMPTY_ORDER_STATE;
    if (!readable) return folded.fields;
    return { ...folded.fields, ...logSilentFields(readable, folded.determined) };
  }
  if (readable) return readable;
  if (!hasHistory) return EMPTY_ORDER_STATE;
  const folded = await foldLogFields(db, orderId);
  return folded ? folded.fields : EMPTY_ORDER_STATE;
};

/**
 * The base a movement arm reads, when the row's figure came from the column.
 *
 * An arm that asks `refundedMinor` is asking what the LOG says this order refunded - `chargeback_won`
 * picks its word from it, and `refund_settled` adds a movement to it - and the column's figure is a
 * different fact that may be the only record of money that moved. Handing a column figure to one of
 * those arms records the money twice or answers the word from the wrong account, so a base whose
 * provenance is `column` is re-read from the log before any event is applied to it. That is the same
 * figure the read path folds, which is what keeps the snapshot and the page saying one thing.
 */
const logConsistentBase = async (
  db: any,
  orderId: string,
  base: OrderStateFields,
): Promise<OrderStateFields> => {
  if (base.refundedMinorSource !== "column") return base;
  const folded = await foldLogFields(db, orderId);
  return {
    ...base,
    refundedMinor: folded ? folded.fields.refundedMinor : 0,
    refundedMinorSource: "none",
  };
};

const alreadyRecorded = async (db: any, key: string) => {
  const seen = await modelOf(db, "order_events").findUnique({
    where: { idempotencyKey: key },
    select: { seq: true },
  });
  return seen ?? null;
};

/**
 * The highest `seq` the order's log already carries, or 0 when it has none.
 *
 * Read so the writer can take a number the log does not already hold. On every order whose log
 * and `stateVersion` were kept in step this is the version before the write, and the append
 * takes the next one; on a row whose log runs past its version it is higher, and the writer
 * heals the pair rather than reusing a number (see `recordOrderEvent`).
 */
const highestSeqInLog = async (db: any, orderId: string): Promise<number> => {
  const newest = await readOrderLog(db, orderId, { direction: "desc", take: 1 });
  const first = newest[0] ?? null;
  return Number(first?.seq ?? 0);
};

/** The kind the writer records when it moves a row's version up to its log's own next number. */
export const SEQ_HEALED_KIND = "log_seq_healed";

/**
 * The heal's compare-and-set on the timestamp the read saw, with an absent field as its own case.
 *
 * `lastEventAt` is nullable and the heal pins on it, because `stateVersion` cannot carry the pin
 * (it is a required `Int`, a row storing BSON null decodes to the schema default 0, and `0`
 * matches nothing). The pin has the same problem one field over, and it had it silently: on a
 * row whose `lastEventAt` was never written the field is ABSENT, Prisma sends `null` as a match
 * on the BSON null, and absent is not null - so the guarded update matched nothing, sent no
 * update at all, and the caller's write was dropped while it recorded that it had happened
 * (lane note: the heal pin on an absent lastEventAt; measured: two aggregates in the query log and no update).
 *
 * `unset()` is this repository's answer to exactly that shape, and it goes in the AND list so it
 * cannot collide with an OR the caller's own terms already carry. A field that does hold a value
 * is pinned to that value, unchanged.
 */
const healPin = (where: Record<string, any>, lastEventAt: Date | null | undefined) => {
  if (lastEventAt !== null && lastEventAt !== undefined) return { ...where, lastEventAt };
  const and = where.AND ? (Array.isArray(where.AND) ? where.AND : [where.AND]) : [];
  return { ...where, AND: [...and, unset("lastEventAt")] };
};

/**
 * Move the row's version by one, and answer the number it landed on.
 *
 * Prisma's `{ increment: 1 }` compiles on Mongo to a pipeline `$set` of `$add: ["$stateVersion", 1]`,
 * and `$add` on a missing or null field yields null: the update matches one row, modifies one row,
 * throws nothing, and the row still has no version afterwards. Two shapes reach that arm - a row
 * written before the column existed, where the field is absent, and a row holding BSON null in a
 * column the schema declares required - and on both the version never moves, so every later append
 * on that row stays on the unguarded path.
 *
 * `$ifNull` makes the expression total: a missing version counts as zero and the row comes out of
 * the write holding 1. It runs on the server in one statement, so the increment stays atomic and no
 * read-then-write window appears where there was none.
 *
 * The filter is the row's own `_id` and nothing else, because the version is the one thing this
 * filter cannot carry: `stateVersion` is a required `Int`, a row holding BSON null decodes to the
 * schema default `0`, and `0` matches no document - the same limit the heal pin is written around
 * above. So the race is refused on the reply rather than in the filter: the pipeline moves the row
 * this call claimed, and a reply that is not the number the caller computed is the only evidence
 * inside this transaction that another writer moved the row first.
 */
/**
 * Whether this handle is a Prisma interactive transaction.
 *
 * Prisma marks the proxy it builds for a `$transaction` callback with
 * `Symbol.for("prisma.client.transaction.id")` and marks nothing else, so a root client cannot
 * carry it by accident and a hand-built double cannot satisfy it without saying so. Asking the
 * marker rather than the absence of `$transaction` is the difference between a check that holds
 * and one a fixture can walk around by leaving a method off.
 */
export const isInteractiveTransactionClient = (client: any): boolean =>
  typeof client?.[Symbol.for("prisma.client.transaction.id")] === "string";

export const advanceVersion = async (db: any, orderId: string, expected: number): Promise<number> => {
  // The version move belongs to a transaction: it is one half of a write whose other half is the
  // event row, and a version that lands without its row (or the other way round) is the state the
  // heal exists to repair. Asserted here, at the write, because a caller that reached this with a
  // root client is a caller whose event and version can commit separately.
  if (!isInteractiveTransactionClient(db)) {
    throw new Error(
      `order ${orderId}: advanceVersion was called with a client that is not an interactive ` +
        `transaction, so the version move would land outside the transaction that appends the event ` +
        `it belongs to. Called from ${callerFrame()}`,
    );
  }
  const client = db as { $runCommandRaw?: (command: any) => PromiseLike<any> };
  if (typeof client?.$runCommandRaw !== "function") {
    throw new Error(
      `order ${orderId}: the client handed to this writer has no $runCommandRaw, so the version cannot be moved - a ` +
        `test double has to answer findAndModify with a row carrying the version the write lands on, ` +
        `{ value: { stateVersion: <that number> } }; an empty { value: {} } is a row with no version, which is ` +
        `the state this write exists to remove. Called from ${callerFrame()}`,
    );
  }
  // `findAndModify` rather than `update`, because it answers the post-image: a reply that carries no
  // row is a failed write rather than a silent one, and this throws on it. It is also a command
  // nothing else in this service uses, so a caller that counts raw `update`s for another collection
  // does not start counting this one.
  const answer: any = await client.$runCommandRaw({
    findAndModify: "orders",
    query: { _id: { $oid: orderId } },
    update: [{ $set: { stateVersion: { $add: [{ $ifNull: ["$stateVersion", 0] }, 1] } } }],
    new: true,
  });
  if (!answer || typeof answer.value !== "object" || answer.value === null) {
    throw new Error(`order ${orderId}: the version write answered without a row (${JSON.stringify(answer)})`);
  }
  // The number the server landed on, read out of the reply. `new: true` asks for the post-image, so
  // `value.stateVersion` is the version the row holds after the pipeline ran - not the number this
  // call computed on the way in. Returning `expected` without reading the reply is what let an empty
  // `{ value: {} }` pass as a successful write: a row with no version answered a number nobody read.
  const landedVersion = answer.value.stateVersion;
  if (typeof landedVersion !== "number" || !Number.isFinite(landedVersion)) {
    throw new Error(
      `order ${orderId}: the version write answered a row holding no version (${JSON.stringify(landedVersion)}), ` +
        `so the version did not move`,
    );
  }
  // Refused below the number this call computed. The claim matched the row and the pipeline is one
  // step, so the row the write touched held at least the version the claim was made against, and a
  // reply under that number means the reply is not the post-image of this write: a stale read, or a
  // double answering a canned number instead of the one its row moved to. Returning it would tell the
  // caller a version the row does not hold, which is the same class of mistake as the empty
  // `{ value: {} }` - a number nobody read reported as a write that landed.
  //
  if (landedVersion < expected) {
    throw new Error(
      `order ${orderId}: the version write answered ${landedVersion}, below the ${expected} this call ` +
        `computed, so the reply is not the row this write landed on - refusing to report a version the ` +
        `row does not hold`,
    );
  }
  // Above is refused too, and this is the arm that keeps the log's chain intact. The caller's number
  // comes from the row it read at the top of this transaction, and the pipeline moves that row by
  // one - so on every path where nothing moved in between, the reply is exactly the caller's number.
  // A reply above it means another writer moved this order between that read and this write, and that
  // writer took the caller's number in the log: committing would append a second event under a seq
  // the log already holds. The projection reads `orderBy seq desc take 1`, so the chain's head is
  // whichever of the two rows that order returns, and the nightly read reports the break.
  //
  // The claim cannot prevent it. `stateVersion` is a required `Int`, a row holding BSON null decodes
  // to the schema default `0`, and `stateVersion: 0` matches no document - so there is no version
  // predicate the claim could carry, which is the same limit the heal pin is written around above.
  // The reply is therefore the only place the race is visible inside this transaction, and refusing
  // it aborts the transaction rather than committing a duplicate: the loser's order write, its
  // snapshot and its event row all go with it, and the winner's log is untouched.
  if (landedVersion > expected) {
    throw new Error(
      `order ${orderId}: the version write answered ${landedVersion}, past the ${expected} this call ` +
        `computed - another writer moved this order between the read and this write, so this event's ` +
        `number is one the log now holds; refusing to commit a duplicate seq`,
    );
  }
  return landedVersion;
};

const append = async (db: any, event: OrderEventInput, key: string, at: Date, seq: number) => {
  await modelOf(db, "order_events").create({
    data: {
      orderId: event.orderId,
      seq,
      at,
      kind: event.kind,
      actorType: event.actorType,
      actorId: event.actorId ?? null,
      idempotencyKey: key,
      data: event.data ?? undefined,
    },
  });
};

// `lastEventAt` dates the newest fact on the log, and an append can carry an older `at` - a repair,
// a redelivery, a backfill writing a 2025 dispute onto a 2026 order. The column takes the later of
// the two, because the heal pin and the next writer read it, and a stamp that points before events
// already on the log is a claim about the row's own history that is not true. One home for the rule
// because both writers below set the column.
const lastEventAtForward = (
  before: { lastEventAt?: Date | null } | null | undefined,
  at: Date,
): Date =>
  before?.lastEventAt && before.lastEventAt.getTime() > at.getTime() ? before.lastEventAt : at;

/**
 * Record a fact and move the order's columns, in the caller's transaction.
 *
 * Returns the shape the write it replaces returned: `count` 1 when this call
 * moved the order, 0 when the claim missed or the event was already recorded.
 * `seq` is the sequence number the event was written under, and it is the order's
 * `stateVersion` after the write - unless the row arrived with a log that already
 * ran past its version, in which case the write takes the log's next number and
 * moves `stateVersion` to it (see the heal below). Both are the same number by
 * construction, which is the invariant the nightly read checks.
 */
export const recordOrderEvent = async (
  db: any,
  event: OrderEventInput,
  projection: OrderProjectionWrite,
): Promise<RecordOrderEventResult> => {
  const at = event.at ?? new Date();

  // The transaction is asserted HERE, at the call site and before the row is read - not only inside
  // `advanceVersion`, which runs after the claim. On a client that is not a transaction the claim
  // commits on its own: the columns, the projection and `lastEventAt` move, and then the version
  // write refuses and the event row is never appended. That leaves the row ahead of its log, which is
  // the state the heal exists to repair and the one a person reads as an order that moved with no
  // record of why. Refusing first means a mis-wired caller writes nothing at all.
  if (!isInteractiveTransactionClient(db)) {
    throw new Error(
      `order ${event.orderId}: recordOrderEvent was called with a client that is not an interactive ` +
        `transaction, so the claim and the version move would commit separately from the event row. ` +
        `Called from ${callerFrame()}`,
    );
  }

  // The row first, because the key may need its position: an event that asks to be positioned is
  // keyed at the version the row holds inside this transaction, which is the version the fact is
  // recorded from. Reading the row before the courtesy read is what lets the key name that number
  // rather than the number the caller happened to read.
  const before = await modelOf(db, "orders").findUnique({
    where: { id: event.orderId },
    select: { stateVersion: true, stateProjection: true, lastEventAt: true, refundedMinor: true },
  });
  const key = orderEventKey(positionedEvent(event, before));

  // A retry of the same fact moves nothing. This is a courtesy read: the unique
  // index is the refusal, and a genuine concurrent duplicate aborts the whole
  // transaction rather than leaving one of the two applied.
  const seen = await alreadyRecorded(db, key);
  if (seen) return { count: 0, seq: seen.seq ?? null };

  // The state snapshot is folded here, from the row's own snapshot and this event, rather
  // than taken from the caller's `data`: one writer, one definition, and the two columns a
  // screen reads plus the nine fields behind them all come out of the same fold. The stamp
  // is the version this write will land on. If a second writer commits between this read
  // and this write, the row ends one version past the stamp and a reader refuses the
  // snapshot - it is never printed as if it had folded the log it sits on.
  // A snapshot that predates the unattributable-refund mark is refused by the reader and carried
  // here: the fold's base wants the fields it does carry, and answering null would make the heal
  // blank every fact the log never named. The mark itself comes from the log on that path.
  const readable =
    readOrderStateProjection(before?.stateProjection ?? null) ??
    readOrderStateProjectionCarryingNoMark(before?.stateProjection ?? null);
  // A row at version 0 has no events behind it, so the identity is its whole log and there
  // is nothing to read. Anything past 0 has a history, and a snapshot this build cannot
  // read must not stand in for it.
  const hasHistory = Number(before?.stateVersion ?? 0) > 0;
  // The stamp is the version this write will land on. If a second writer commits between
  // this read and this write, the row ends one version past the stamp and a reader refuses
  // the snapshot - it is never printed as if it had folded the log it sits on.
  // The number this write lands on, and the log's own next number. They are the same on every
  // order whose log and version were kept in step, which is every order this writer has
  // appended to - but a row seeded, back-filled, or written before this module existed can
  // carry a log that runs past its version, and the next append would then take a number the
  // log already holds. The index on (orderId, seq) is unique (prisma/schema.prisma, @@unique), so
  // the duplicate is refused rather than written - and it is refused as a key error the caller did
  // not choose, in a transaction that then rolls back. So the writer takes the higher of the two,
  // and when that is the log's number it moves `stateVersion` up to it in the same update - one
  // number in the version, the stamp and the appended row.
  // What the row actually holds, kept apart from the number the stamp is computed from. A row
  // written before the column existed holds no version at all - `stateVersion` is not nullable
  // in the schema, so what it holds is nothing rather than zero, and a heal that pinned the
  // literal 0 on such a row matched nothing: the guarded update dropped the caller's write while
  // the caller recorded that it had happened. That is the failure this shape exists to refuse,
  // so a version claim is sent only where there is a version to claim. `null` is not a filter
  // this schema can express - `stateVersion` is a required `Int`, and Prisma refuses to build
  // the where rather than sending it, which is how a chargeback win's order write came to
  // vanish while its dispute row committed. A pin of the derived 0 matches nothing on such a
  // row. So the set is unguarded there: the same exposure this writer had on every row before
  // the heal existed, on rows that predate the column, and a write that can race beats a write
  // that silently does not happen.
  const versionAsRead = before?.stateVersion ?? null;
  // A row with no version has nothing behind it, so this write lands on the first one.
  // Spelled as the two cases rather than as `Number(versionAsRead ?? 0)`: the number is the
  // same, and a reader no longer has to work out whether the 0 is a version the row holds.
  const landed = versionAsRead === null ? 1 : Number(versionAsRead) + 1;
  const logHighest = await highestSeqInLog(db, event.orderId);
  const heals = logHighest + 1 > landed;
  // The base this event folds onto. Read here rather than above because the answer depends on
  // whether this write is a heal, and a heal folds the log (see `foldBase`).
  const previous = await logConsistentBase(
    db,
    event.orderId,
    await foldBase(db, event.orderId, readable, heals, hasHistory),
  );
  // The heal records its own row first, so the log stays continuous: the marker takes the
  // log's next number and this event takes the one after it.
  const seq = heals ? logHighest + 2 : landed;
  const stateProjection = {
    // The column answers only where the log did not, and the log here includes the event this
    // write is recording. Seeding the base with it instead would let a movement arm add the
    // column's figure to the event's - `refund_settled` sums movements - and record the money
    // twice on a row that already carried it.
    ...withColumnRefundedMinor(applyOrderEvent(previous, event), before?.refundedMinor ?? null),
    version: seq,
  };

  const claimed = await modelOf(db, "orders").updateMany({
    // The claim is pinned to the write's own timestamp. `stateVersion` cannot carry this pin: it is a
    // required `Int`, a row storing BSON null decodes to the schema default `0`, and the client will
    // not build a `null` filter for a required column - so `stateVersion: 0` matches no document
    // holding null and the update returns 0. That is how a chargeback win's order write came to be
    // dropped while its dispute row committed. `lastEventAt` is nullable, so `null` is a filter the
    // client will build, and every write this module makes sets it. Two limits, stated where the
    // guard is: it is millisecond resolution, so two writes in the same millisecond do not separate,
    // and a writer that moves the row without touching the log is not caught by it - the caller's own
    // claim still guards the columns it names.
    // On a heal, and on a row that holds no version, the claim is pinned to the write's own
    // timestamp instead of the version. `stateVersion` cannot carry that pin: it is a required `Int`,
    // a row storing BSON null decodes to the schema default `0`, and `stateVersion: 0` matches no
    // document holding null - the update returns 0, the writer reads that as "another writer got
    // there", and the caller's write is dropped with no error anywhere. The client will not even
    // build a `null` filter for a required column, so there is no version predicate to write for
    // those rows at all. `lastEventAt` is nullable, so `null` is a filter the client will build, and
    // every write this module makes sets it. Two limits, stated where the guard is: it is
    // millisecond resolution, so two writes in the same millisecond do not separate, and a writer
    // that moves the row without touching the log is not caught by it - the caller's own claim still
    // guards the columns it names.
    where: heals ? healPin(projection.where, before?.lastEventAt) : projection.where,
    data: {
      ...projection.data,
      stateProjection,
      // The heal sets the version, because there the number comes from the log rather than the row.
      // Everywhere else the version is moved after the claim, by one server-side statement: see
      // advanceVersion, which is what keeps a row with no version from staying that way.
      // A row with no version is SET rather than incremented. Prisma's `{ increment: 1 }` compiles on
      // Mongo to a pipeline `$set` of `$add: ["$stateVersion", 1]`, and `$add` on a missing or null
      // field yields null: the update matches one row, modifies one row, throws nothing, and the row
      // still has no version afterwards. So on the two shapes that reach this arm - a row written
      // before the column existed, and a row holding BSON null - the number this call computed is
      // written absolutely, and the row comes out of the write holding 1. A row that already has a
      // version keeps the increment, which is atomic and needs no read.
      ...(heals ? { stateVersion: { set: seq } } : {}),
      lastEventAt: lastEventAtForward(before, at),
    },
  });
  if (claimed.count !== 1) return { count: 0, seq: null };
  // The version moves on the server, where `$ifNull` can make a missing one count as zero: see
  // advanceVersion for why the typed increment cannot.
  if (!heals) await advanceVersion(db, event.orderId, seq);

  if (heals) {
    const discriminator = `heal:${logHighest}`;
    await append(
      db,
      {
        orderId: event.orderId,
        kind: SEQ_HEALED_KIND,
        actorType: "system",
        discriminator,
        data: { from: versionAsRead, logHighest },
      } as OrderEventInput,
      orderEventKey({ kind: SEQ_HEALED_KIND, orderId: event.orderId, discriminator }),
      at,
      logHighest + 1,
    );
  }
  await append(db, event, key, at, seq);
  return { count: 1, seq };
};

/**
 * Record a fact about an order whose columns this call does not move.
 *
 * Two callers. The order's creation, where the row is written with its first state by
 * `orders.create` and the placement event has to say so. And a refund writer appending
 * `refund_settled` from inside the transaction that has ALREADY moved the row's business columns:
 * what that caller avoids is the business-column write and the claim `recordOrderEvent` makes -
 * `projection.data` under `projection.where` - not the projection write, which this function performs
 * along with the row's version move. On the reconciliation clear it also avoids a second claim where
 * the pin is that the close and the refund on it are one write. The reason is positional, not
 * general: this is for a caller already inside the transaction that moved the row. A caller outside
 * one moves a column and uses recordOrderEvent.
 */
export const recordOrderEventOnly = async (
  db: any,
  event: OrderEventInput,
): Promise<RecordOrderEventResult> => {
  const at = event.at ?? new Date();

  // The transaction is asserted HERE, at the call site and before the row is read - not only inside
  // `advanceVersion`, which runs after the claim. On a client that is not a transaction the claim
  // commits on its own: the columns, the projection and `lastEventAt` move, and then the version
  // write refuses and the event row is never appended. That leaves the row ahead of its log, which is
  // the state the heal exists to repair and the one a person reads as an order that moved with no
  // record of why. Refusing first means a mis-wired caller writes nothing at all.
  if (!isInteractiveTransactionClient(db)) {
    throw new Error(
      `order ${event.orderId}: recordOrderEventOnly was called with a client that is not an interactive ` +
        `transaction, so the claim and the version move would commit separately from the event row. ` +
        `Called from ${callerFrame()}`,
    );
  }
  // The row first, for the same reason as `recordOrderEvent`: an event that asks to be positioned
  // is keyed at the row's version, and that number is only known after the read.
  const before = await modelOf(db, "orders").findUnique({
    where: { id: event.orderId },
    // `lastEventAt` is here because the heal below pins on it, and a read that did not select it
    // leaves it undefined - which the pin reads as "absent" whatever the row holds, so a heal on
    // a row that does carry one would match nothing and drop the write. No caller reaches the
    // heal today (the order's creation is the only one, and its row carries no timestamp and an
    // empty log), which is exactly why this is a word now rather than a cut later.
    select: { stateVersion: true, stateProjection: true, lastEventAt: true, refundedMinor: true },
  });
  const key = orderEventKey(positionedEvent(event, before));
  const seen = await alreadyRecorded(db, key);
  if (seen) return { count: 0, seq: seen.seq ?? null };
  // The row is created with its first state by `orders.create`, so this is the event that
  // says so and there is no snapshot to fold from but the identity.
  //
  // The same two numbers `recordOrderEvent` takes, for the same reason: the log's next number
  // wins when a row arrives carrying a log its version never caught up with.
  // What the row actually holds, kept apart from the number the stamp is computed from. A row
  // written before the column existed holds no version at all - `stateVersion` is not nullable
  // in the schema, so what it holds is nothing rather than zero, and a heal that pinned the
  // literal 0 on such a row matched nothing: the guarded update dropped the caller's write while
  // the caller recorded that it had happened. That is the failure this shape exists to refuse,
  // so a version claim is sent only where there is a version to claim. `null` is not a filter
  // this schema can express - `stateVersion` is a required `Int`, and Prisma refuses to build
  // the where rather than sending it, which is how a chargeback win's order write came to
  // vanish while its dispute row committed. A pin of the derived 0 matches nothing on such a
  // row. So the set is unguarded there: the same exposure this writer had on every row before
  // the heal existed, on rows that predate the column, and a write that can race beats a write
  // that silently does not happen.
  const versionAsRead = before?.stateVersion ?? null;
  // A row with no version has nothing behind it, so this write lands on the first one.
  // Spelled as the two cases rather than as `Number(versionAsRead ?? 0)`: the number is the
  // same, and a reader no longer has to work out whether the 0 is a version the row holds.
  const landed = versionAsRead === null ? 1 : Number(versionAsRead) + 1;
  const logHighest = await highestSeqInLog(db, event.orderId);
  const heals = logHighest + 1 > landed;
  const seq = heals ? logHighest + 2 : landed;
  // The same base as `recordOrderEvent`, and for the same reason: a heal folds the log rather
  // than the snapshot that is behind it. This writer's own rows are born with their first state,
  // so the heal is the only case here where the snapshot is not the identity - which is exactly
  // the case a fix in the other writer would have missed.
  // A snapshot that predates the unattributable-refund mark is refused by the reader and carried
  // here: the fold's base wants the fields it does carry, and answering null would make the heal
  // blank every fact the log never named. The mark itself comes from the log on that path.
  const readable =
    readOrderStateProjection(before?.stateProjection ?? null) ??
    readOrderStateProjectionCarryingNoMark(before?.stateProjection ?? null);
  const previous = await logConsistentBase(
    db,
    event.orderId,
    await foldBase(db, event.orderId, readable, heals, Number(versionAsRead ?? 0) > 0),
  );
  const stateProjection = {
    // Same order as the other writer, and for the same reason: the column is a fallback for a
    // figure the log never named, so it lands after the event, never under it.
    ...withColumnRefundedMinor(applyOrderEvent(previous, event), before?.refundedMinor ?? null),
    version: seq,
  };

  const moved = await modelOf(db, "orders").updateMany({
    // The same pin as `recordOrderEvent`, for the same reason.
    where: heals ? healPin({ id: event.orderId }, before?.lastEventAt) : { id: event.orderId },
    data: {
      stateProjection,
      ...(heals ? { stateVersion: { set: seq } } : {}),
      lastEventAt: lastEventAtForward(before, at),
    },
  });
  if (moved.count !== 1) return { count: 0, seq: null };
  if (!heals) await advanceVersion(db, event.orderId, seq);

  if (heals) {
    const discriminator = `heal:${logHighest}`;
    await append(
      db,
      {
        orderId: event.orderId,
        kind: SEQ_HEALED_KIND,
        actorType: "system",
        discriminator,
        data: { from: versionAsRead, logHighest },
      } as OrderEventInput,
      orderEventKey({ kind: SEQ_HEALED_KIND, orderId: event.orderId, discriminator }),
      at,
      logHighest + 1,
    );
  }
  await append(db, event, key, at, seq);
  return { count: 1, seq };
};



/**
 * Run a writer in a transaction, when the call site has none of its own.
 *
 * Ten of the 22 call sites were a bare conditional update. A bare write cannot
 * share an atomic unit with the event append, so each of them is wrapped here.
 * The wrapper is deliberately the same shape the service already uses elsewhere
 * (completeOrders, the cancel route): one retry on a write conflict, then the
 * error surfaces. A conflict is the one error that is safe to retry - the
 * transaction rolled back, so nothing was appended and nothing moved, and the
 * second attempt reads the state the winner committed.
 *
 * What changes for the caller: a conflict now arrives as P2034 instead of
 * possibly succeeding on the second Mongo attempt. The retry covers the ordinary
 * case; a site that must never surface a conflict is a site that needs its own
 * handler, and that is called out in the PR rather than papered over here.
 */
export const recordOrderEventIn = async (
  db: any,
  event: OrderEventInput,
  projection: OrderProjectionWrite,
): Promise<RecordOrderEventResult> => {
  // A transaction client has no $transaction of its own, so this is the test for
  // which handle was handed over. When it is a transaction, the atomicity is the
  // caller's and this joins it.
  if (typeof db?.$transaction === "function") return withOrderEvent(db, event, projection);
  if (isInteractiveTransactionClient(db)) return recordOrderEvent(db, event, projection);
  // Neither: a handle that can write but cannot open a transaction. The fallback that used to
  // stand here wrote the row and the event as two commits, which is the shape the lost-webhook
  // refund row is open for - a crash between them leaves the order and its log disagreeing, and
  // nothing in the tree can tell that state from one where the event was never written. Every
  // production handle is one of the two above (the Prisma client, or a transaction it opened), so
  // this refuses a shape that only a double produces rather than a path the service uses.
  throw new Error(
    `recordOrderEventIn was handed a client that is neither a Prisma client nor an interactive ` +
      `transaction for order ${event.orderId}, so the event would be written outside the ` +
      `transaction that owns it. Called from ${callerFrame()}`,
  );
};

export const withOrderEvent = async (
  prisma: Pick<PrismaClient, "$transaction">,
  event: OrderEventInput,
  projection: OrderProjectionWrite,
  /**
   * A second event to write in the SAME transaction, after the claim lands.
   *
   * For the arms that close an order and move a refund figure in one write: the close is a fact the
   * fold needs on its own, and the movement needs an event of its own, and neither may exist without
   * the other. It is here rather than a call after this function returns because the transaction is
   * this function's - an append after it would commit separately, and a crash between the two commits
   * leaves the column moved and the log silent, which is the defect the append closes.
   *
   * Runs only when the claim landed (`count === 1`): a refused claim moved nothing, so there is no
   * movement for the log to record, and the caller's own refusal branch stays the answer. It is
   * inside the retried attempt, so a write conflict rolls the column and the append back together.
   * If it throws, the close rolls back with it - a close recorded without the movement it caused is
   * the defect, not a degraded state.
   */
  followUp?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<RecordOrderEventResult> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const result = await recordOrderEvent(tx, event, projection);
          if (result.count === 1 && followUp) await followUp(tx);
          return result;
        },
        { maxWait: 5000, timeout: 15000 },
      );
    } catch (error) {
      if (attempt >= 1 || !isWriteConflict(error)) throw error;
    }
  }
};

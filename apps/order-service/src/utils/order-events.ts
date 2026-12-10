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

import type { OrderEventActor, OrderEventKind } from "@packages/utils/order-state";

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

const alreadyRecorded = async (db: any, key: string) => {
  const seen = await modelOf(db, "order_events").findUnique({
    where: { idempotencyKey: key },
    select: { seq: true },
  });
  return seen ?? null;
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

/**
 * Record a fact and move the order's columns, in the caller's transaction.
 *
 * Returns the shape the write it replaces returned: `count` 1 when this call
 * moved the order, 0 when the claim missed or the event was already recorded.
 * `seq` is the sequence number the event was written under, which is the order's
 * `stateVersion` after the write.
 */
export const recordOrderEvent = async (
  db: any,
  event: OrderEventInput,
  projection: OrderProjectionWrite,
): Promise<RecordOrderEventResult> => {
  const at = event.at ?? new Date();
  const key = orderEventKey(event);

  // A retry of the same fact moves nothing. This is a courtesy read: the unique
  // index is the refusal, and a genuine concurrent duplicate aborts the whole
  // transaction rather than leaving one of the two applied.
  const seen = await alreadyRecorded(db, key);
  if (seen) return { count: 0, seq: seen.seq ?? null };

  const claimed = await modelOf(db, "orders").updateMany({
    where: projection.where,
    data: {
      ...projection.data,
      stateVersion: { increment: 1 },
      lastEventAt: at,
    },
  });
  if (claimed.count !== 1) return { count: 0, seq: null };

  const row = await modelOf(db, "orders").findUnique({
    where: { id: event.orderId },
    select: { stateVersion: true },
  });
  const seq = Number(row?.stateVersion ?? 1);
  await append(db, event, key, at, seq);
  return { count: 1, seq };
};

/**
 * Record a fact about an order whose columns this call does not move.
 *
 * One caller: the order's creation, where the row is written with its first
 * state by `orders.create` and the placement event has to say so. Everything
 * else moves a column and uses recordOrderEvent.
 */
export const recordOrderEventOnly = async (
  db: any,
  event: OrderEventInput,
): Promise<RecordOrderEventResult> => {
  const at = event.at ?? new Date();
  const key = orderEventKey(event);
  const seen = await alreadyRecorded(db, key);
  if (seen) return { count: 0, seq: seen.seq ?? null };

  const moved = await modelOf(db, "orders").updateMany({
    where: { id: event.orderId },
    data: { stateVersion: { increment: 1 }, lastEventAt: at },
  });
  if (moved.count !== 1) return { count: 0, seq: null };

  const row = await modelOf(db, "orders").findUnique({
    where: { id: event.orderId },
    select: { stateVersion: true },
  });
  const seq = Number(row?.stateVersion ?? 1);
  await append(db, event, key, at, seq);
  return { count: 1, seq };
};

const isWriteConflict = (error: any): boolean =>
  error?.code === "P2034" ||
  /WriteConflict|TransientTransactionError/i.test(String(error?.message ?? ""));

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
  return recordOrderEvent(db, event, projection);
};

export const withOrderEvent = async (
  prisma: any,
  event: OrderEventInput,
  projection: OrderProjectionWrite,
): Promise<RecordOrderEventResult> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(
        (tx: any) => recordOrderEvent(tx, event, projection),
        { maxWait: 5000, timeout: 15000 },
      );
    } catch (error) {
      if (attempt >= 1 || !isWriteConflict(error)) throw error;
    }
  }
};

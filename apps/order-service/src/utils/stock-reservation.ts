import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";
import type { Prisma } from "@prisma/client";

const logger = createLogger("order-service");

// How long a checkout session holds its stock. This is the same window the
// buyer sees for the checkout session, so a paid card and a cash-on-delivery
// order compete fairly: whoever checks out first keeps the stock. Zeyad can
// tune it with STOCK_RESERVATION_MINUTES.
const parsed = Number(process.env.STOCK_RESERVATION_MINUTES ?? 10);
export const RESERVATION_MINUTES =
  Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 10;
export const RESERVATION_MS = RESERVATION_MINUTES * 60 * 1000;

// A buyer who is still on the checkout page keeps their hold alive: each read
// slides the window forward. The cap stops a parked tab from holding stock for
// as long as it stays open, so the hold is generous but bounded.
const parsedMax = Number(
  process.env.STOCK_RESERVATION_MAX_MINUTES ?? RESERVATION_MINUTES * 3,
);
export const MAX_CHECKOUT_MINUTES =
  Number.isFinite(parsedMax) && parsedMax >= RESERVATION_MINUTES
    ? Math.floor(parsedMax)
    : RESERVATION_MINUTES * 3;
export const MAX_CHECKOUT_MS = MAX_CHECKOUT_MINUTES * 60 * 1000;

/**
 * How much longer a checkout may hold stock. Starts as a full reservation
 * window, shrinks as the cap approaches, and reaches zero at the cap.
 */
export const remainingCheckoutMs = (
  startedAtMs: number,
  nowMs: number,
): number => {
  const untilCap = startedAtMs + MAX_CHECKOUT_MS - nowMs;
  return Math.max(0, Math.min(RESERVATION_MS, untilCap));
};

/**
 * One product can sit on several cart lines: two sizes of one shirt are two
 * lines with one product id. Every step in this file works per product (the
 * reservation row is unique per session and product), so the lines are summed
 * before anything is written or moved. Without this, the second line's insert
 * lost the unique key and its units were never reserved.
 */
const sumByProduct = (
  lines: Array<{ productId: string; quantity: number }>,
): Map<string, number> => {
  const totals = new Map<string, number>();
  for (const line of lines) {
    totals.set(line.productId, (totals.get(line.productId) ?? 0) + line.quantity);
  }
  return totals;
};

export interface ReservationLine {
  id: string;
  quantity: number;
}

/**
 * Move each line's quantity from available stock into reservedStock, or move
 * nothing at all. Must run inside a transaction so a partial reservation
 * rolls back. The conditional update is the atomic guard: two buyers cannot
 * reserve the same last unit.
 */
/** What this session still holds, per product. */
export async function heldUnitsByProduct(
  sessionId: string,
): Promise<Map<string, number>> {
  const rows = await prisma.stock_reservations.findMany({
    where: { sessionId, state: "held" },
    select: { productId: true, quantity: true },
  });
  const held = new Map<string, number>();
  for (const row of rows) {
    held.set(row.productId, (held.get(row.productId) ?? 0) + row.quantity);
  }
  return held;
}

/**
 * Move units this buyer already holds from the session they are replacing into
 * the session they are starting, capped at what the new cart asks for. The
 * counters do not move: those units are already reserved, and giving them back
 * only to take them again is what let a competing checkout take them in the
 * gap. Whatever the old session still holds beyond the new cart stays with it
 * and is released with it once the new session commits.
 */
export async function transferHeldRows(
  tx: Prisma.TransactionClient,
  fromSessionId: string,
  toSessionId: string,
  cart: ReservationLine[],
): Promise<void> {
  // A session whose rows all moved must stay recognisably tracked: its release
  // would otherwise find no rows, and a session with no rows releases nothing -
  // the units it no longer holds would stay reserved under the newer session
  // with no row to give them back. Inferring that from this request's own read
  // is not enough, because another tab can move the rows out first. So the move
  // leaves a marker row behind.
  let moved = false;
  let markerProductId: string | null = null;
  const wanted = sumByProduct(
    cart.map((line) => ({ productId: line.id, quantity: line.quantity })),
  );

  for (const [productId, quantity] of wanted) {
    const rows = await tx.stock_reservations.findMany({
      where: { sessionId: fromSessionId, productId, state: "held" },
      select: { id: true, quantity: true },
    });
    let remaining = quantity;
    for (const row of rows) {
      if (remaining <= 0) break;
      const take = Math.min(row.quantity, remaining);
      // Claimed by state, not by id alone: the cron or a cancel can release
      // this row between the read above and this write, and moving a released
      // row would leave the new session holding nothing while the checkout
      // commits, which is an oversell. A lost row leaves `remaining` as it is,
      // so the reserve below covers it from real stock.
      if (take === row.quantity) {
        // `sessionId` is half of the unique key, so moving a row onto a session that already
        // holds the same product is a duplicate key, and inside a MongoDB transaction that
        // aborts the whole thing. The same named error the reservation create throws says the
        // one thing the caller can act on: run the transaction again.
        // The result is typed rather than inferred: the client here is `any`, and an inferred
        // generic comes back `unknown`, so the count below would not compile. Naming the shape
        // also keeps the count read where it is written, which is what the strict scanner needs
        // to see it as read.
        const moved = await asReservationRace<{ count: number }>(
          tx.stock_reservations.updateMany({
            where: { id: row.id, state: "held" },
            data: { sessionId: toSessionId },
          }),
          productId,
        );
        if (moved.count !== 1) continue;
      } else {
        // Part of the row moves: the rest stays with the old session, which
        // releases it after this one commits.
        const moved = await tx.stock_reservations.updateMany({
          where: { id: row.id, state: "held" },
          data: { quantity: { decrement: take } },
        });
        if (moved.count !== 1) continue;
        await asReservationRace(
          tx.stock_reservations.create({
            data: { sessionId: toSessionId, productId, quantity: take, state: "held" },
          }),
          productId,
        );
      }
      remaining -= take;
      moved = true;
      markerProductId = productId;
    }
  }

  if (moved && markerProductId) {
    // Only when the old session has nothing left: a leftover held row already
    // marks it as tracked, and a marker for the same product would collide
    // with the row it split from.
    const remainingRows = await tx.stock_reservations.count({
      where: { sessionId: fromSessionId },
    });
    if (remainingRows === 0) {
      // The one of these three that a real pair of requests reaches: two tabs replacing the same
      // old session both count it empty and both write its marker for the same product, and the
      // unique key refuses the second. That is a race, not a fault - the retry finds the marker
      // in place - so it is named here rather than left to abort the checkout as a 500.
      await asReservationRace(
        tx.stock_reservations.create({
          data: {
            sessionId: fromSessionId,
            productId: markerProductId,
            quantity: 0,
            state: "transferred",
          },
        }),
        markerProductId,
      );
    }
  }
}

/**
 * Thrown when another checkout wrote this session's reservation first. On
 * MongoDB a duplicate key aborts the interactive transaction, so the caller
 * cannot recover here: it has to run the whole transaction again, where the
 * row is already visible.
 */
/**
 * A duplicate key from a reservation write, as the error the checkout retries.
 *
 * Only P2002 is converted. Anything else is rethrown untouched, which is what keeps a real fault
 * a fault: a duplicate is a race this transaction can lose and win again, a missing column or a
 * bad value is not. It wraps the promise rather than the call so the count the write returns is
 * still read where it is written - a `let` assigned inside a try is a count the guards that scan
 * this file can no longer see.
 */
const asReservationRace = async <T>(write: PromiseLike<T>, productId: string): Promise<T> => {
  try {
    return await write;
  } catch (error) {
    if ((error as any)?.code === "P2002") throw new ReservationRaceError(productId);
    throw error;
  }
};

export class ReservationRaceError extends Error {
  constructor(productId: string) {
    super(
      `A concurrent checkout wrote the reservation for product ${productId} first.`,
    );
    this.name = "ReservationRaceError";
  }
}

/**
 * The purge only ever deletes a product it has already marked `isDeleted`, and
 * that mark lands before it reads the product's reservation rows. So a product
 * that is already deleted is one whose document can go at any moment, and a
 * hold written onto it outlives it: the order is created, the buyer pays, and
 * the release finds no product to give the units back to, so they vanish with
 * the order already placed.
 *
 * `isDeleted` is optional on products and a document written without it is not
 * deleted, so an absent field has to match as well. On Mongo `{ not: true }`
 * alone matches nothing when the column is absent, which is why the shared
 * two-arm clause is used rather than a single-arm filter.
 *
 * It goes through `withProductNotDeleted`, which puts the clause in the where's
 * AND list. Spread as a top-level OR it would have worked only until this where
 * grew an OR of its own - a sale-price or starting-date arm, both of which
 * exist in the catalogue reads - and then the guard would have been replaced
 * silently by whichever OR came last.
 */

export async function reserveCartStock(
  tx: Prisma.TransactionClient,
  cart: ReservationLine[],
  sessionId: string,
): Promise<void> {
  const totals = sumByProduct(
    cart.map((line) => ({ productId: line.id, quantity: line.quantity })),
  );

  for (const [productId, quantity] of totals) {
    let toReserve = quantity;
    // The row is read first, and only created when it is missing. It used to
    // be the other way round, catching P2002 and carrying on, which cannot
    // work on MongoDB: a duplicate key aborts the interactive transaction, so
    // the next statement in it fails with "Transaction ... has been aborted"
    // and the buyer gets a 500. Reading first is safe inside the transaction
    // because the transfer and the reserve run in the same one, so a row that
    // is there is either this session's own or one moved in by the transfer.
    const existing = await tx.stock_reservations.findFirst({
      where: { sessionId, productId, state: "held" },
      select: { id: true, quantity: true },
    });
    if (existing) {
      // A retry of the same checkout, or units transferred in from the session
      // the buyer is replacing. Only the shortfall needs to move, and a row
      // that is no longer held reserves nothing (a released session is never
      // resumed).
      const shortfall = quantity - existing.quantity;
      if (shortfall <= 0) continue;
      // Claimed by state, not by id alone: a release can land between the read
      // and this write, and bumping a released row would hold nothing.
      const bumped = await tx.stock_reservations.updateMany({
        where: { id: existing.id, state: "held" },
        data: { quantity: { increment: shortfall } },
      });
      if (bumped.count !== 1) throw new ReservationRaceError(productId);
      toReserve = shortfall;
    } else {
      try {
        await tx.stock_reservations.create({
          data: {
            sessionId,
            productId,
            quantity,
            state: "held",
          },
        });
      } catch (error: any) {
        // Another request for this session inserted the row between our read
        // and this write. The unique index is still the claim that decides who
        // wins; the loser asks for a fresh transaction rather than reading a
        // transaction that the duplicate key just killed.
        if (error?.code === "P2002") throw new ReservationRaceError(productId);
        throw error;
      }
    }

    const held = await tx.products.updateMany({
      // A deleted product matches nothing here, so the line fails as short and
      // the transaction takes the row back with it. The buyer is told the item
      // is not available instead of paying for one the purge is removing.
      where: withProductNotDeleted({ id: productId, stock: { gte: toReserve } }),
      data: {
        stock: { decrement: toReserve },
        reservedStock: { increment: toReserve },
      },
    });
    // Throwing rolls the row back with the rest of the transaction, so a line
    // that could not be held leaves nothing behind.
    if (held.count === 0) {
      throw new ValidationError(
        "One of the items does not have enough stock left.",
      );
    }
  }
}

/**
 * Turn a session's held rows into sold ones, for one order only. A multi-shop
 * cart completes shop by shop, so committing the whole session would mark the
 * other shop's rows sold and its units could never be released.
 *
 * The row converts whole, not the order's share of it, and that is why the check
 * the reconciliation clear runs before it (shortfallsAtClear,
 * utils/reconciliation-stock.ts) refuses a hold larger than the order needs: this
 * moves the session's entire held quantity into totalSales, so a surplus hold
 * would sell units no order contains. No sequence reaches that shape today: a
 * session's rows are written from the cart that becomes its orders, so a held row
 * for a product is the whole of that order's need for it; a stranded order has
 * held 0, because the sweep released its hold when it abandoned the order; and a
 * partial hold is refused before this runs. That is read from the code rather
 * than run: nothing here exercises the sweep that releases a stranded order's
 * hold, so treat it as an argument, not a test. It becomes reachable as soon as an
 * order's lines can shrink after its reservation is taken, or a session can hold
 * for a product it does not order. Whoever gets there should not make this take
 * the excess, which would sell units no order contains: the two need one owner for
 * the excess and the other reading that answer. Nor is the answer to convert the
 * row and report the excess as taken from available stock, which is the shape that
 * looks like it satisfies both call sites: those units would then be counted
 * twice, once sold and once still in stock. The excess has to be released, not
 * sold and not reported as available - which is why the clear refuses it and hands
 * it to a person rather than guessing.
 */
export async function commitReservation(
  tx: Prisma.TransactionClient,
  details: {
    sessionId: string;
    orderId: string;
    items: Array<{ productId: string; quantity: number }>;
  },
): Promise<string[]> {
  const committed: string[] = [];
  // Summed per product: a session holds one row per product, so a second line
  // of the same product has no row of its own to claim.
  for (const productId of sumByProduct(details.items).keys()) {
    const item = { productId };
    const row = await tx.stock_reservations.findFirst({
      where: { sessionId: details.sessionId, productId: item.productId, state: "held" },
      select: { id: true, quantity: true },
    });
    if (!row) {
      // No held row for this line: either the session predates the table, or
      // its reservation is already spent. The order still completes from
      // available stock, but that is worth seeing.
      logger.warning(
        `No held reservation for product ${item.productId} in session ${details.sessionId} (order ${details.orderId}); completing from available stock.`,
      );
      continue;
    }

    const claimed = await tx.stock_reservations.updateMany({
      where: { id: row.id, state: "held" },
      data: { state: "committed", orderId: details.orderId },
    });
    if (claimed.count !== 1) continue;

    const converted = await tx.products.updateMany({
      where: { id: item.productId, reservedStock: { gte: row.quantity } },
      data: {
        reservedStock: { decrement: row.quantity },
        totalSales: { increment: row.quantity },
      },
    });
    // The row is sold either way; when the counter had nothing left to convert
    // the caller takes the units from available stock instead.
    if (converted.count === 1) {
      committed.push(item.productId);
    } else {
      // Recorded on the row before the caller completes the sale, in this same
      // transaction: a log line is not a record, and the units this reservation
      // failed to convert stay in reservedStock with nothing behind them. The
      // marker is what lets that surplus be attributed to this order and
      // product instead of being an anonymous number in a job's report.
      await tx.stock_reservations.updateMany({
        where: { id: row.id },
        data: { reservationLostAt: new Date() },
      });
      // The row is committed but the counter was already short of it, so
      // reservedStock and the rows now disagree, and the caller takes this line
      // from available stock. A lost increment or decrement lands exactly here,
      // so this is a drift path rather than a one-off repair: it recurs on every
      // commit of that product until the counter is put back in step, which is
      // what the reserved stock reconcile exists to do.
      logger.warning(
        `Reservation row ${row.id} for product ${item.productId} committed in session ${details.sessionId} (order ${details.orderId}) but the product had no reserved stock to convert; reservedStock is short of its rows.`,
      );
    }
  }
  return committed;
}

/**
 * Give a reservation back: available stock goes up, reservedStock goes down.
 * Best effort and per line, so one weird row never blocks the rest. Lines
 * whose reservation is not there (for example an order from before
 * reservations existed) are skipped and logged, never driven negative.
 */
/**
 * A release whose claim could not move the counter.
 *
 * Thrown inside the transaction so the claim rolls back with it, and turned into
 * the counter-short outcome outside. Not a failure to log and move on: it means
 * the counter is there and cannot cover the row, so the row has to stay held and
 * the discrepancy keeps an owner.
 */
class CounterMiss extends Error {
  constructor(readonly rowId: string) {
    super(`reservation row ${rowId} could not move its counter`);
  }
}

// How many times a release re-runs a transaction that lost a write race. A
// conflict here means another writer touched the same product document between
// this transaction's read and its commit - a commit and a release of two
// different rows of one product is the usual pair - and the retry succeeds once
// that writer has committed, which is why it waits rather than firing straight
// away. Bounded, because a conflict that never clears is the database in trouble
// rather than a race; the row then stays held and the caller is told.
const RELEASE_ATTEMPTS = 3;

type ReleaseOutcome =
  | { outcome: "released" }
  // The product is gone: nothing can be given back, and the row must stop
  // holding units that no longer exist.
  | { outcome: "released-dangling" }
  // The counter is absent (a product written before the field existed, or one a
  // raw write nulled). The units go back to stock and the counter stays absent,
  // which reads as zero once the row is released.
  | { outcome: "released-absent-counter" }
  | { outcome: "counter-short" }
  | { outcome: "failed"; error: unknown };

/**
 * Release one held row, retrying a transaction that lost a write race.
 *
 * The retry belongs here rather than at the call sites: only the abandonment
 * sweep reads the result, and the other nine callers bare-await a release for a
 * cancelled or failed order. Without it a conflict there leaves the units
 * reserved with nothing left to try again, and the generic handler reports it as
 * "reservedStock does not cover it", which sends an operator to the reconcile
 * for something a retry fixes.
 */
/**
 * The give-back, as one conditional write.
 *
 * Three states reach a release that could not move the counter with a plain
 * conditional update, and this write handles all three atomically:
 *
 * - the counter is absent (a product written before the field existed, or one
 *   whose counter a raw write nulled): the filter matches on `reservedStock:
 *   null` - in a query that means absent or explicit null - the units go back to
 *   stock, and `$$REMOVE` leaves the counter absent, which reads as zero once the
 *   row holds nothing;
 * - the counter is there and covers the row: it is decremented in the same write;
 * - the counter is there and short: nothing matches, `n` comes back 0, and the row
 *   stays held for the reconcile, which is the case that repairs short counters.
 *
 * `$type` rather than `$exists` (a query operator, rejected in a pipeline), and
 * `$in: [..., ["missing", "null"]]` rather than `$type` alone: `$type` reports an
 * explicit null as present, and `$subtract: [null, 2]` would then put the counter
 * back to null while the stock went up - units given back and the counter
 * corrupted in a new way. Nothing stops a raw write setting a null counter, so
 * that state is reachable.
 *
 * `updatedAt` is set here because Prisma applies `@updatedAt` client-side: a raw
 * write leaves it stale otherwise, and this product would be the only one in the
 * codebase whose counter moved without its timestamp moving.
 *
 * The asymmetry between the two fields is deliberate and worth knowing: this
 * pipeline treats an absent counter as zero but assumes `stock` is a number, so
 * `$add` against a missing or null stock writes null, and the product then never
 * matches `stock: { gte }` again - unsellable rather than oversold. `stock` is
 * required (`prisma/schema.prisma`), so that is only reachable through the same
 * raw-write anomaly this write exists to survive, which is why the asymmetry is
 * written down here rather than guarded.
 *
 * The divergence from the reconcile is deliberate and stays written down: this
 * write treats an absent counter as zero and gives the units back, because it has
 * one row in hand and must finish it; the reconcile reports the same product as
 * unwritable and writes nothing, because it has no basis to invent a counter.
 * Different questions, different answers, so neither is mistaken for an oversight.
 *
 * Treating the two absent states in the same write also closes a window an
 * earlier version of this change carried: reading "is the counter absent" and
 * then writing were two steps, and a counter created between them - the reconcile
 * raising it, or a backfill run on the product while a release was in flight -
 * left the units back in stock and still counted as reserved, an excess the
 * reconcile never lowers. The filter and the write are now one document write, so
 * a counter that appears mid-release is decremented by it like any other.
 */
const giveBackStock = async (
  tx: Prisma.TransactionClient,
  row: { id: string; productId: string; quantity: number },
): Promise<number> => {
  const res = await tx.$runCommandRaw({
    update: "products",
    updates: [
      {
        q: {
          _id: { $oid: row.productId },
          $or: [{ reservedStock: null }, { reservedStock: { $gte: row.quantity } }],
        },
        u: [
          {
            $set: {
              stock: { $add: ["$stock", row.quantity] },
              reservedStock: {
                $cond: [
                  { $in: [{ $type: "$reservedStock" }, ["missing", "null"]] },
                  "$$REMOVE",
                  { $subtract: ["$reservedStock", row.quantity] },
                ],
              },
              updatedAt: "$$NOW",
            },
          },
        ],
        multi: false,
        upsert: false,
      },
    ],
  });

  // A rejected pipeline does not throw: the command answers ok: 1 with n: 0 and
  // the reason in writeErrors, which is indistinguishable from a legitimate
  // "nothing to release" and reports success. Inside a transaction the error
  // aborts the transaction instead and this check never fires; it fires when the
  // write autocommits, which is exactly what a driver that stopped attaching the
  // session to the transaction would give us - the failure the rollback spec
  // guards. Either way a pipeline that was refused must never read as a release.
  const writeErrors = Array.isArray(res?.writeErrors) ? res.writeErrors : [];
  if (writeErrors.length > 0) {
    throw new Error(`products update was rejected: ${JSON.stringify(writeErrors[0])}`);
  }
  // No count is not a successful write: the row stays held and the caller is told.
  if (typeof res?.n !== "number") {
    throw new Error("products update returned no matched count");
  }
  return res.n;
};

/**
 * The documents a `$runCommandRaw` cursor answered with, as a list.
 *
 * The command's result is `Prisma.JsonValue`, so the cursor and its batches are a union until
 * something narrows them: under the `any` this function used to take, `res?.cursor?.firstBatch`
 * compiled and nothing proved the result was shaped that way. This reads the shape instead of
 * asserting it - a result that is not an object, or a cursor that is not an object, answers an
 * empty list, which is the same answer the failed lookup below gives.
 */
const rawCursorBatch = (result: Prisma.JsonValue): Prisma.JsonArray => {
  const cursor =
    typeof result === "object" && result !== null && !Array.isArray(result)
      ? (result as Prisma.JsonObject).cursor
      : null;
  if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) return [];
  const batches = cursor as Prisma.JsonObject;
  if (Array.isArray(batches.firstBatch)) return batches.firstBatch;
  if (Array.isArray(batches.nextBatch)) return batches.nextBatch;
  return [];
};

/**
 * Is this product's `reservedStock` field absent rather than zero?
 *
 * Prisma answers the schema default for an absent field - 0, with the property
 * present - so the row cannot tell the two apart, and a where-clause on
 * `reservedStock: null` is rejected for a required Int. This is the same raw
 * command the reconcile uses for the same question.
 *
 * It is a log line and nothing else: which state the release handled was decided
 * by giveBackStock's filter, and a wrong answer here only mislabels a message. A
 * failed lookup answers "not absent", which logs the plainer line.
 */
const counterIsAbsent = async (tx: Prisma.TransactionClient, productId: string): Promise<boolean> => {
  try {
    const res = await tx.$runCommandRaw({
      find: "products",
      filter: { _id: { $oid: productId }, reservedStock: null },
      projection: { _id: 1 },
      batchSize: 1,
    });
    const batch = rawCursorBatch(res);
    return batch.length > 0;
  } catch {
    return false;
  }
};

/**
 * Release part of one held row and keep the rest of its hold.
 *
 * The same transaction as the whole-row release with one difference: the claim is
 * the decrement rather than the state transition, so only a row that still holds
 * at least this many units moves and it keeps the units it does not give back.
 * Without this, a caller that named fewer units than the row held had them all
 * given back: a cart cut from three to one released the other two while its order
 * still needed one, and a second buyer took them.
 *
 * A row another writer moved so that it no longer holds this many is reported as
 * failed rather than released: the units this call was asked to give back are
 * still held, and the caller's next run reads the row as it now is. Reporting it
 * as released would say units came back that did not.
 */
const releasePartOfRow = async (
  row: { id: string; productId: string; quantity: number },
  units: number,
): Promise<ReleaseOutcome> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const outcome = await prisma.$transaction(async (tx) => {
        const claimed = await tx.stock_reservations.updateMany({
          where: { id: row.id, state: "held", quantity: { gte: units } },
          data: { quantity: { decrement: units } },
        });
        if (claimed.count !== 1) return "changed" as const;

        const matched = await giveBackStock(tx, {
          id: row.id,
          productId: row.productId,
          quantity: units,
        });
        if (matched === 0) {
          const product = await tx.products.findUnique({
            where: { id: row.productId },
            select: { id: true },
          });
          // Present and short: the counter cannot cover what is being given back,
          // so the row keeps it. Throwing aborts the decrement with the write.
          if (product) throw new CounterMiss(row.id);
          // Gone: there is nothing to give the units back to, and the decrement
          // stands.
          return "released-dangling" as const;
        }
        return (await counterIsAbsent(tx, row.productId))
          ? ("released-absent-counter" as const)
          : ("released" as const);
      });
      if (outcome === "changed") {
        return {
          outcome: "failed",
          error: new Error(
            `reservation row ${row.id} no longer holds the ${units} unit(s) this release was asked for`,
          ),
        };
      }
      return { outcome } as ReleaseOutcome;
    } catch (error) {
      if (error instanceof CounterMiss) {
        return { outcome: "counter-short" };
      }
      if (isWriteConflict(error) && attempt < RELEASE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
        logger.warning(
          `Partial release of reservation row ${row.id} for product ${row.productId} lost a write race (attempt ${attempt} of ${RELEASE_ATTEMPTS}); retrying it rather than reporting the counter as short.`,
        );
        continue;
      }
      return { outcome: "failed", error };
    }
  }
};

const releaseHeldRow = async (row: {
  id: string;
  productId: string;
  quantity: number;
}): Promise<ReleaseOutcome> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // The row's transition and the give-back are one transaction. Claiming the
      // row and then failing to give the units back left the row saying released
      // while the counter still held them, and nothing would ever find that stock
      // again: the row is what makes the release happen once. Keeping the
      // give-back inside this transaction also keeps it inside the retry below,
      // so a write conflict on the product is retried rather than reported as a
      // counter that cannot cover the row.
      const outcome = await prisma.$transaction(async (tx) => {
        // Whoever wins this transition owns the release; a second release for
        // the same session finds nothing to claim and touches no stock.
        const claimed = await tx.stock_reservations.updateMany({
          where: { id: row.id, state: "held" },
          data: { state: "released" },
        });
        if (claimed.count !== 1) return "released" as const;

        const matched = await giveBackStock(tx, row);
        if (matched === 0) {
          const product = await tx.products.findUnique({
            where: { id: row.productId },
            select: { id: true },
          });
          if (product) {
            // Present and short: the reconcile's case, so the row has to keep
            // holding. Throwing aborts the transaction, which rolls the claim
            // back with the write - the row is never released without its units
            // moving. A compensating update would be a second write in a window
            // of its own.
            throw new CounterMiss(row.id);
          }
          // Gone: there is nothing to give the units back to, and a row holding
          // units that no longer exist keeps its order in the abandonment sweep
          // for ever.
          return "released-dangling" as const;
        }

        // The write moved. Which of the two states it was in only shapes the log
        // line, and the answer cannot come back from the update itself.
        return (await counterIsAbsent(tx, row.productId))
          ? ("released-absent-counter" as const)
          : ("released" as const);
      });
      return { outcome } as ReleaseOutcome;
    } catch (error) {
      if (error instanceof CounterMiss) {
        // The counter is there and short. Total by construction: every await in
        // this function is inside this try, and nine of the ten callers
        // bare-await the release, so nothing may reject out of it.
        return { outcome: "counter-short" };
      }
      if (isWriteConflict(error) && attempt < RELEASE_ATTEMPTS) {
        // A short backoff: three immediate attempts can collide with the same
        // in-flight writer and lose every one of them - a measured 120ms write
        // lock burned three immediate attempts in about 14ms of wall time. The
        // two other conflict retries in this service wait the same way, and a
        // conflict that outlasts the spaced attempts still leaves the row held
        // for the next run rather than losing it.
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
        logger.warning(
          `Release of reservation row ${row.id} for product ${row.productId} lost a write race (attempt ${attempt} of ${RELEASE_ATTEMPTS}); retrying it rather than reporting the counter as short.`,
        );
        continue;
      }
      return { outcome: "failed", error };
    }
  }
};

/**
 * Release part of one held row: units a session holds beyond what its order needs.
 *
 * A reconciliation clear refuses an order whose session holds more than the order
 * contains, because commitReservation converts the row's whole quantity and the
 * excess would be recorded as sold. The refusal told an admin to "release the
 * surplus hold" and nothing could: releaseReservation works a session by product
 * and names no row, so using it there would reach whichever rows the session
 * holds, not the one the clear has to shrink.
 *
 * This gives back exactly the units named and leaves the row holding the rest, so
 * the clear that follows converts what the order contains and nothing more. The
 * decrement and the give-back are one transaction with the same claim the whole-row
 * release uses: a row another writer already moved is not released twice, and a
 * counter that cannot cover the excess aborts the whole thing, leaving the row as
 * it was rather than half-released.
 */
export async function releaseExcessUnits(details: {
  rowId: string;
  productId: string;
  quantity: number;
  reason: string;
}): Promise<{ released: boolean; stuck: boolean }> {
  const { rowId, productId, quantity, reason } = details;
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { released: false, stuck: false };
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      const outcome = await prisma.$transaction(async (tx) => {
        // The claim is the decrement: only a row that still holds at least this
        // many units moves, and it keeps the rest of its hold.
        const claimed = await tx.stock_reservations.updateMany({
          where: { id: rowId, state: "held", quantity: { gte: quantity } },
          data: { quantity: { decrement: quantity } },
        });
        if (claimed.count !== 1) return "gone" as const;

        const matched = await giveBackStock(tx, { id: rowId, productId, quantity });
        if (matched === 0) {
          const product = await tx.products.findUnique({
            where: { id: productId },
            select: { id: true },
          });
          // Present and short: the counter cannot cover the excess, so the row
          // has to keep it. Throwing aborts the decrement with the write.
          if (product) throw new CounterMiss(rowId);
          // Gone: there is nothing to give the units back to, and the decrement
          // stands.
          return "released-dangling" as const;
        }
        return "released" as const;
      });

      if (outcome === "gone") return { released: false, stuck: false };
      logger.warning(
        `Released ${quantity} surplus unit(s) of product ${productId} from reservation row ${rowId}: ${reason}`,
      );
      return { released: true, stuck: false };
    } catch (error) {
      if (error instanceof CounterMiss) {
        return { released: false, stuck: true };
      }
      if (isWriteConflict(error) && attempt < RELEASE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
        continue;
      }
      logger.error(
        `Could not release ${quantity} surplus unit(s) of product ${productId} from reservation row ${rowId} (${reason}): ${(error as any)?.message || error}`,
      );
      return { released: false, stuck: true };
    }
  }
}

export async function releaseReservation(details: {
  sessionId?: string | null;
  items: Array<{ productId: string; quantity: number }>;
  reason: string;
}): Promise<{ released: number; stuck: number }> {
  const { sessionId, items, reason } = details;
  // `stuck` counts rows whose counter could not cover them and which stayed
  // held. A caller that can retry - the abandonment sweep - needs that number:
  // the row is the record, and a release that could not happen must not look
  // like one that did. `released` counts rows: a session with nothing to
  // release reports zero. A row that is only partly
  // released counts once, as released: what is left of its hold is the caller's
  // to keep, not a failure to report.
  //
  // `items` is what to give back, per product, and it is the only way to say
  // how much: there is one path now, and it needs the per-product quantities.
  // They were once ignored on it: any product named
  // had its whole row released, so a caller asking for one unit of a hold of
  // three got all three back while its order still needed one of them - the
  // surplus went on sale and another buyer took it, which is the oversell
  // releaseExcessUnits below exists to avoid. An empty list still means the
  // whole hold: it is how the replaced-session path releases a session whose
  // cart is gone, and it is the only way to ask for everything.
  let releasedRows = 0;
  let stuckRows = 0;

  if (sessionId) {
    // Any row at all, in any state, means this session is tracked by the
    // table. Its held rows are then the only thing to release: once they are
    // all released or committed, a second release must do nothing. Asking for
    // held rows alone would make a session whose hold is spent indistinguishable
    // from one that never reserved, and the second release would then log the
    // no-rows error at a session that is behaving exactly as it should.
    const tracked = await prisma.stock_reservations.count({
      where: { sessionId },
    });
    if (tracked > 0) {
      const held = await prisma.stock_reservations.findMany({
        where: {
          sessionId,
          state: "held",
          ...(items.length > 0
            ? { productId: { in: items.map((item) => item.productId) } }
            : {}),
        },
        select: { id: true, productId: true, quantity: true },
      });

      // What the caller asked for, per product. Summed for the same reason as
      // the reserve: two lines of one product are one hold, and releasing them
      // line by line would give the second one back twice.
      const wanted = items.length > 0 ? sumByProduct(items) : null;

      for (const row of held) {
        // How many of this row's units the caller named. A product it did not
        // name keeps its hold; a caller that named more than the row holds gets
        // the row, which is what it meant.
        const asked = wanted === null ? row.quantity : wanted.get(row.productId) ?? 0;
        if (asked <= 0) continue;
        const take = Math.min(asked, row.quantity);
        // One line failing must not skip the rest: a release that gives back
        // three of four holds is far better than one that gives back none.
        const result =
          take === row.quantity
            ? await releaseHeldRow(row)
            : await releasePartOfRow(row, take);
        if (result.outcome === "released") {
          releasedRows += 1;
          if (wanted !== null) wanted.set(row.productId, asked - take);
          continue;
        }
        if (
          result.outcome === "released-dangling" ||
          result.outcome === "released-absent-counter"
        ) {
          releasedRows += 1;
          if (wanted !== null) wanted.set(row.productId, asked - take);
          // Both are repairs of a data anomaly, so they are counted as released
          // and named here: the row held nothing that could still be given back.
          logger.warning(
            result.outcome === "released-dangling"
              ? `Reservation row ${row.id} for product ${row.productId} (qty ${row.quantity}) released with no stock write: the product no longer exists (${reason}).`
              : `Reservation row ${row.id} for product ${row.productId} (qty ${row.quantity}) released: the product has no reservedStock counter, so the ${row.quantity} unit(s) went back to stock and the counter stays absent (${reason}).`,
          );
          continue;
        }
        stuckRows += 1;
        if (result.outcome === "counter-short") {
          logger.warning(
            `Reservation row ${row.id} for product ${row.productId} (qty ${row.quantity}) stays held: reservedStock does not cover it (${reason}). The reserved stock reconcile raises the counter to the held rows and the next release completes; until then these units are still counted as reserved.`,
          );
          continue;
        }
        logger.error(
          `Failed to release reservation row ${row.id} for product ${row.productId} (qty ${row.quantity}, ${reason}): ${result.error}`,
        );
      }
      return { released: releasedRows, stuck: stuckRows };
    }

  }

  // Nothing to work from, and nothing is given back.
  //
  // A session the table has no row for never took a hold through it: the row is
  // written in the same transaction that moves the counter (reserveCartStock),
  // rows are never deleted, and a transfer leaves a marker row behind, so a
  // session that ever held units still has a row here. A session with no id at
  // all cannot be tied to a hold in the first place.
  //
  // This used to release such a session by decrementing products.reservedStock
  // by the aggregate quantity of `items`, for checkout sessions created before
  // the table shipped. That path is gone (row 281): a clean database has no
  // session that predates the table, and on any database the decrement gave
  // back units no row could account for, straight out of whatever else the
  // counter covered - another buyer's hold, when the guard let it through.
  //
  // It logs at error rather than warning because reaching here means a caller
  // lost the session id or released a session it never reserved, and either one
  // would otherwise leave units reserved for good behind a line nobody reads.
  logger.error(
    `No reservation rows for session ${sessionId ?? "(none)"} (${reason}); nothing was released. ` +
      `A release has to name the session that took the hold: the ${items.length} line(s) it passed stay reserved.`,
  );

  return { released: releasedRows, stuck: stuckRows };
}

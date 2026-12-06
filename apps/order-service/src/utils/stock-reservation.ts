import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { isWriteConflict } from "./order-refund-record";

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
  tx: any,
  fromSessionId: string,
  toSessionId: string,
  cart: ReservationLine[],
): Promise<void> {
  // A session whose rows all moved must stay recognisably tracked: its release
  // would otherwise find no rows and take the legacy aggregate path, giving
  // back units a newer session now holds. Inferring that from this request's
  // own read is not enough, because another tab can move the rows out first.
  // So the move leaves a marker row behind.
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
        const moved = await tx.stock_reservations.updateMany({
          where: { id: row.id, state: "held" },
          data: { sessionId: toSessionId },
        });
        if (moved.count !== 1) continue;
      } else {
        // Part of the row moves: the rest stays with the old session, which
        // releases it after this one commits.
        const moved = await tx.stock_reservations.updateMany({
          where: { id: row.id, state: "held" },
          data: { quantity: { decrement: take } },
        });
        if (moved.count !== 1) continue;
        await tx.stock_reservations.create({
          data: { sessionId: toSessionId, productId, quantity: take, state: "held" },
        });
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
      await tx.stock_reservations.create({
        data: {
          sessionId: fromSessionId,
          productId: markerProductId,
          quantity: 0,
          state: "transferred",
        },
      });
    }
  }
}

/**
 * Thrown when another checkout wrote this session's reservation first. On
 * MongoDB a duplicate key aborts the interactive transaction, so the caller
 * cannot recover here: it has to run the whole transaction again, where the
 * row is already visible.
 */
export class ReservationRaceError extends Error {
  constructor(productId: string) {
    super(
      `A concurrent checkout wrote the reservation for product ${productId} first.`,
    );
    this.name = "ReservationRaceError";
  }
}

export async function reserveCartStock(
  tx: any,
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
      where: { id: productId, stock: { gte: toReserve } },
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
 */
export async function commitReservation(
  tx: any,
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
 * Raised inside the release transaction to roll the row's claim back.
 *
 * Not a failure to log and move on: it means the counter could not cover the
 * row, and the row has to stay held so the discrepancy keeps an owner.
 */
/**
 * A release whose claim could not move the counter.
 *
 * Thrown inside the transaction so the claim rolls back, then decided outside
 * it. It has to be decided outside: telling a counter that is genuinely short
 * from one that was never written needs a raw command, because Prisma answers
 * the schema default for an absent field and cannot filter a required field for
 * absence - and a raw command does not run on a transaction handle.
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
  // The counter is absent (a product written before the field existed), so no
  // conditional can match it. The units go back to stock; the counter stays
  // absent, which reads as zero once the row is released.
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
 * Is this product's `reservedStock` field absent rather than zero?
 *
 * Prisma answers the schema default for an absent field - 0, with the property
 * present - so the row cannot tell the two apart, and a where-clause on
 * `reservedStock: null` is rejected for a required Int. This is the same raw
 * command the reconcile uses for the same question. A failed lookup answers "not
 * absent", which leaves the row held, the safe direction.
 */
const absentCounter = async (prisma: any, productId: string): Promise<boolean> => {
  try {
    const res = await prisma.$runCommandRaw({
      find: "products",
      filter: { _id: { $oid: productId }, reservedStock: null },
      projection: { _id: 1 },
      batchSize: 1,
    });
    const batch = res?.cursor?.firstBatch ?? res?.cursor?.nextBatch ?? [];
    return batch.length > 0;
  } catch {
    return false;
  }
};

/** Release a row that has no counter to move, in one write. */
const finishWithoutCounter = async (
  row: { id: string; productId: string; quantity: number },
  giveUnitsBack: boolean,
): Promise<ReleaseOutcome> => {
  const outcome = await prisma.$transaction(async (tx) => {
    const claimed = await tx.stock_reservations.updateMany({
      where: { id: row.id, state: "held" },
      data: { state: "released" },
    });
    // Somebody else released it between the two attempts: the units are already
    // accounted for, so this is done either way.
    if (claimed.count !== 1) return "released" as const;
    if (giveUnitsBack) {
      await tx.products.updateMany({
        where: { id: row.productId },
        data: { stock: { increment: row.quantity } },
      });
    }
    return giveUnitsBack ? ("released-absent-counter" as const) : ("released-dangling" as const);
  });
  return { outcome };
};

/**
 * What a release that could not move the counter actually hit.
 *
 * Three states produce the same miss, and only one of them is the reconcile's to
 * repair. The other two have to be recognised rather than left held, because a
 * held row is the only thing keeping its order in the abandonment sweep: the
 * order would be retried every run and never finish.
 *
 * The divergence from the reconcile is deliberate and worth keeping in view: the
 * release treats an absent counter as zero and gives the units back, because it
 * has one row in hand and must finish it; the reconcile reports the same product
 * as unwritable and writes nothing, because it has no basis to invent a counter.
 * Different questions, different answers, both written down here so neither is
 * mistaken for an oversight.
 */
const decideMissedRelease = async (row: {
  id: string;
  productId: string;
  quantity: number;
}): Promise<ReleaseOutcome> => {
  const product = await prisma.products.findUnique({
    where: { id: row.productId },
    select: { id: true },
  });
  // The product is gone: nothing to give back, so the row must stop holding.
  if (!product) return finishWithoutCounter(row, false);

  // The counter was never written: the units go back to stock and the counter
  // stays absent, which reads as zero, which is the truth once the row holds
  // nothing.
  if (await absentCounter(prisma, row.productId)) return finishWithoutCounter(row, true);

  // The counter is there and short: the reconcile repairs exactly that, so the
  // row stays held and the caller is told.
  return { outcome: "counter-short" };
};

const releaseHeldRow = async (row: {
  id: string;
  productId: string;
  quantity: number;
}): Promise<ReleaseOutcome> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // The row's transition and the counter move are one write. Claiming the
      // row and then failing to give the units back left the row saying released
      // while the counter still held them, and nothing would ever find that
      // stock again: the row is what makes the release happen once.
      const outcome = await prisma.$transaction(async (tx) => {
        // Whoever wins this transition owns the release; a second release for
        // the same session finds nothing to claim and touches no stock.
        const claimed = await tx.stock_reservations.updateMany({
          where: { id: row.id, state: "held" },
          data: { state: "released" },
        });
        if (claimed.count !== 1) return "released" as const;

        const released = await tx.products.updateMany({
          where: { id: row.productId, reservedStock: { gte: row.quantity } },
          data: {
            stock: { increment: row.quantity },
            reservedStock: { decrement: row.quantity },
          },
        });
        if (released.count === 1) return "released" as const;

        // Roll the claim back and decide outside: the row is the only record
        // that these units are still counted as reserved, and marking it
        // released while the counter stays put leaves them in reservedStock with
        // nothing behind them - an excess, which the reconcile deliberately never
        // lowers.
        throw new CounterMiss(row.id);
      });
      return { outcome } as ReleaseOutcome;
    } catch (error) {
      if (error instanceof CounterMiss) {
        return decideMissedRelease(row);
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

export async function releaseReservation(details: {
  sessionId?: string | null;
  items: Array<{ productId: string; quantity: number }>;
  reason: string;
}): Promise<{ released: number; stuck: number }> {
  const { sessionId, items, reason } = details;
  // `stuck` counts rows whose counter could not cover them and which stayed
  // held. A caller that can retry - the abandonment sweep - needs that number:
  // the row is the record, and a release that could not happen must not look
  // like one that did. `released` counts rows too, not the legacy aggregate
  // lines, which have no row that can be stuck.
  let releasedRows = 0;
  let stuckRows = 0;

  if (sessionId) {
    // Any row at all, in any state, means this session is tracked by the
    // table. Its held rows are then the only thing to release: once they are
    // all released or committed, a second release must do nothing. Falling
    // through to the aggregate path here would give back units that are no
    // longer reserved, straight out of another buyer's hold.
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

      for (const row of held) {
        // One line failing must not skip the rest: a release that gives back
        // three of four holds is far better than one that gives back none.
        const result = await releaseHeldRow(row);
        if (result.outcome === "released") {
          releasedRows += 1;
          continue;
        }
        if (
          result.outcome === "released-dangling" ||
          result.outcome === "released-absent-counter"
        ) {
          releasedRows += 1;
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

    // A session created before this table existed has no rows at all. One
    // whose rows were transferred to a newer session is not in this case: the
    // transfer leaves a marker row behind, so it never reaches here. Its
    // units are still held in the counter, so they are released the old way
    // and logged loudly: this path goes away once every live session predates
    // the table.
    //
    // A release that runs while the same session's reserve transaction is
    // still open would also see no rows and land here, and the reserve would
    // then commit its increment on top. No caller does that today: session
    // replacement only ever targets an older session that finished reserving,
    // and every other release follows a claimed order, which exists only
    // after the reserve committed. It would break if a caller ever released a
    // session id it had minted but not yet finished reserving, for example a
    // failure handler inside createPaymentSession.
    logger.warning(
      `No reservation rows for session ${sessionId} (${reason}); releasing ${items.length} line(s) by the aggregate counter.`,
    );
  }

  // Summed per product for the same reason as the reserve: two lines of one
  // product are one hold, and releasing them line by line would give the
  // second one back twice.
  for (const [productId, quantity] of sumByProduct(items)) {
    try {
      const released = await prisma.products.updateMany({
        where: { id: productId, reservedStock: { gte: quantity } },
        data: {
          stock: { increment: quantity },
          reservedStock: { decrement: quantity },
        },
      });
      if (released.count === 0) {
        logger.warning(
          `No reservation to release for product ${productId} (qty ${quantity}, ${reason}); leaving stock as is.`,
        );
      }
    } catch (error) {
      logger.error(
        `Failed to release reservation for product ${productId} (${reason}): ${error}`,
      );
    }
  }

  return { released: releasedRows, stuck: stuckRows };
}

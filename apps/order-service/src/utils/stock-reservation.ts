import { ValidationError } from "@packages/error-handler";
import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";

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
export async function reserveCartStock(
  tx: any,
  cart: ReservationLine[],
  sessionId: string,
): Promise<void> {
  for (const line of cart) {
    // A retry of the same checkout must not reserve twice. The row is the
    // record of what this session already holds, so it answers before the
    // product is touched at all.
    const already = await tx.stock_reservations.findUnique({
      where: { sessionId_productId: { sessionId, productId: line.id } },
      select: { state: true },
    });
    if (already) continue;

    const held = await tx.products.updateMany({
      where: { id: line.id, stock: { gte: line.quantity } },
      data: {
        stock: { decrement: line.quantity },
        reservedStock: { increment: line.quantity },
      },
    });
    if (held.count === 0) {
      throw new ValidationError(
        "One of the items does not have enough stock left.",
      );
    }

    try {
      await tx.stock_reservations.create({
        data: { sessionId, productId: line.id, quantity: line.quantity, state: "held" },
      });
    } catch (error: any) {
      // Two requests racing the same session: the other one wrote the row, so
      // this one is already accounted for.
      if (error?.code !== "P2002") throw error;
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
  for (const item of details.items) {
    const row = await tx.stock_reservations.findFirst({
      where: { sessionId: details.sessionId, productId: item.productId, state: "held" },
      select: { id: true, quantity: true },
    });
    if (!row) continue; // a reservation from before this table existed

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
    if (converted.count === 1) committed.push(item.productId);
  }
  return committed;
}

/**
 * Give a reservation back: available stock goes up, reservedStock goes down.
 * Best effort and per line, so one weird row never blocks the rest. Lines
 * whose reservation is not there (for example an order from before
 * reservations existed) are skipped and logged, never driven negative.
 */
export async function releaseReservation(details: {
  sessionId?: string | null;
  items: Array<{ productId: string; quantity: number }>;
  reason: string;
}): Promise<void> {
  const { sessionId, items, reason } = details;

  if (sessionId) {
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

    if (held.length > 0) {
      for (const row of held) {
        // Whoever wins this transition owns the release; a second release for
        // the same session finds nothing to claim and touches no stock.
        const claimed = await prisma.stock_reservations.updateMany({
          where: { id: row.id, state: "held" },
          data: { state: "released" },
        });
        if (claimed.count !== 1) continue;

        const released = await prisma.products.updateMany({
          where: { id: row.productId, reservedStock: { gte: row.quantity } },
          data: {
            stock: { increment: row.quantity },
            reservedStock: { decrement: row.quantity },
          },
        });
        if (released.count === 0) {
          logger.warning(
            `Reservation row ${row.id} released but product ${row.productId} had no reserved stock to give back (qty ${row.quantity}, ${reason}).`,
          );
        }
      }
      return;
    }

    // A session created before this table existed has no rows. Its units are
    // still held in the counter, so they are released the old way and logged
    // loudly: this path goes away once every live session predates it.
    logger.warning(
      `No reservation rows for session ${sessionId} (${reason}); releasing ${items.length} line(s) by the aggregate counter.`,
    );
  }

  for (const item of items) {
    try {
      const released = await prisma.products.updateMany({
        where: { id: item.productId, reservedStock: { gte: item.quantity } },
        data: {
          stock: { increment: item.quantity },
          reservedStock: { decrement: item.quantity },
        },
      });
      if (released.count === 0) {
        logger.warning(
          `No reservation to release for product ${item.productId} (qty ${item.quantity}, ${reason}); leaving stock as is.`,
        );
      }
    } catch (error) {
      logger.error(
        `Failed to release reservation for product ${item.productId} (${reason}): ${error}`,
      );
    }
  }
}

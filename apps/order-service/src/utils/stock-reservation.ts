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
): Promise<void> {
  for (const line of cart) {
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
  }
}

/**
 * Give a reservation back: available stock goes up, reservedStock goes down.
 * Best effort and per line, so one weird row never blocks the rest. Lines
 * whose reservation is not there (for example an order from before
 * reservations existed) are skipped and logged, never driven negative.
 */
export async function releaseReservation(
  items: Array<{ productId: string; quantity: number }>,
  reason: string,
): Promise<void> {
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

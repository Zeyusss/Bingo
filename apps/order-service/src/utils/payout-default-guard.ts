import type { Prisma } from "@prisma/client";
import prisma from "@packages/libs/prisma";
import { isWriteConflict } from "@packages/utils/write-conflict";

// Which payout destination is a shop's default is decided by one write, and that write has to
// be exclusive.
//
// Measured at 045c457a: two concurrent creates that both asked for isDefault: true both
// answered 201, both rows were written, and the shop ended holding two rows flagged default.
// Reproduced twice, through the real handler, with a sequential control on a fresh shop
// coming out with one default. A transaction alone does not close it, and the reason is worth
// keeping: the two transactions share no document - each clears `{ shopId, isDefault: true }`,
// which matches nothing on a shop that has no default yet, and each inserts its own row - and
// Mongo aborts a transaction only on a write conflict with another's writes. A transaction
// gives atomicity, not mutual exclusion.
//
// So the write takes a per-shop guard row first, the shape the withdrawal commit uses on the
// shop's hold row: every destination create bumps one document, two transactions that bump the
// same document cannot both commit, and the loser is retried against a snapshot that now
// contains the winner's row. The guard holds no money and its counter means nothing; only the
// write matters.
//
// Not a unique partial index on `{ shopId, isDefault: true }`: Prisma cannot express a partial
// index on Mongo, it would need a raw createIndex at boot, and it would fail to build on any
// shop that already holds two defaults - which is exactly the state this bug leaves behind. It
// is not the fix, and it should not be re-proposed as one.
//
// Requires a replica set, as every transaction in this service does.
const RETRY_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 4;
const BACKOFF_CEILING_MS = 40;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isDuplicateKey = (error: any): boolean =>
  error?.code === "P2002" || error?.code === 11000;

/**
 * Mongo's write conflict, however it arrives: Prisma maps an aborted transaction to P2034, the
 * driver reports 112 / "WriteConflict", and a conflict raised inside the callback carries the
 * label in its message. Any of them means the transaction wrote nothing and can be tried again
 * against a fresh snapshot.
 */


/** The shop's guard row, created once. A duplicate here is the row already existing. */
const ensureGuard = async (client: any, shopId: string): Promise<void> => {
  try {
    await client.payout_default_guards.create({ data: { shopId, serial: 0 } });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  }
};

export type PayoutDestinationWrite =
  | { ok: true; row: any; attempts: number }
  // Every attempt lost the guard row to another write. Nothing was written; the caller says so
  // rather than reporting a failure the seller would read as their own mistake.
  | { ok: false; reason: "busy"; attempts: number };

/**
 * Write one destination, with the shop's default flag settled.
 *
 * `wantsDefault` is the request's own answer. When it is true the row that holds the flag is
 * cleared inside the same transaction, so the shop keeps exactly one default and it is the
 * later request - the same answer the sequential path gives. A retried loser therefore ends as
 * the default, not as a second row beside the winner: a seller who asked for this number to be
 * the default gets it, instead of being silently downgraded because another tab was saving at
 * the same moment.
 */
export const writePayoutDestination = async (
  // The row as the caller built it, typed by the schema rather than as an open record: a create
  // whose payload the compiler cannot see is a money row that can be written with a field missing,
  // and the `any` on the transaction callback was what let that through.
  data: Prisma.seller_payout_methodsUncheckedCreateInput,
  options: { shopId: string; wantsDefault: boolean },
  client: any = prisma,
): Promise<PayoutDestinationWrite> => {
  const shopId = String(options.shopId);

  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    await ensureGuard(client, shopId);
    try {
      return await client.$transaction(async (tx: Prisma.TransactionClient) => {
        // The bump is the serialization point, and it comes first: whatever this transaction
        // reads of the destination set afterwards is read after the winner committed.
        const bumped = await tx.payout_default_guards.updateMany({
          where: { shopId },
          data: { serial: { increment: 1 } },
        });
        if (!(bumped?.count >= 1)) {
          // No guard row after ensureGuard. Try again rather than write without the point.
          throw Object.assign(new Error("payout default guard row is missing"), {
            retryable: true,
          });
        }

        if (options.wantsDefault) {
          // Zero matches is the ordinary case - a shop's first destination has no default to
          // clear - and it is not a silent failure here: the create below sets the flag, and
          // the guard row above is what keeps a second default from being written beside it.
          await tx.seller_payout_methods.updateMany({
            where: { shopId, isDefault: true },
            data: { isDefault: false },
          });
        }

        const row = await tx.seller_payout_methods.create({ data });
        return { ok: true as const, row, attempts: attempt };
      });
    } catch (error: any) {
      if (error?.retryable === true || isWriteConflict(error)) {
        // Full jitter over a growing window, so contenders spread out instead of colliding in
        // lockstep. The cost only lands on a write that keeps losing.
        const ceiling = Math.min(
          BACKOFF_CEILING_MS,
          BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1),
        );
        await sleep(Math.random() * ceiling);
        continue;
      }
      throw error;
    }
  }

  return { ok: false, reason: "busy", attempts: RETRY_ATTEMPTS };
};

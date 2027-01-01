import type { Prisma } from "@prisma/client";
import prisma from "@packages/libs/prisma";
import { COUNTED_TOWARD_CAPS } from "@packages/utils/seller-withdrawal";
import { isWriteConflict } from "@packages/utils/write-conflict";
import { rowAmountMinor } from "@packages/utils/seller-ledger";
import { pendingRequestRowsFor } from "./withdrawal-request-rows";
import { coolingSentence } from "@packages/utils/seller-payout-destinations";

// Where a withdrawal request stops being a decision and becomes a commitment.
//
// `decideWithdrawalRequest` is pure and reads the balance once. Two requests made at the
// same moment both read the same pending total, both pass "amount <= available", and the
// unique idempotency key does not stop them - they are two different requests with two
// different keys. 100.00 available and two 100.00 requests committed 200.00, which is the
// hole this file closes.
//
// The check and the insert happen in one Mongo transaction, and every commit first bumps
// the shop's own `withdrawal_holds` document. That write is the serialization point: two
// transactions touching the same document cannot both commit, Mongo aborts the loser, and
// the retry re-reads the pending rows inside a fresh snapshot - which now include the
// winner - and refuses. The document holds no money and its counter means nothing; only
// the write matters.
//
// What this does not close: the ledger figure (`capMinor`) is read outside the transaction,
// so a refund landing between that read and the commit is not seen. That bounds how much a
// seller can commit at one moment; it is not a second request slipping past the first.
//
// Requires a replica set, as every transaction here does.

// Sixteen, measured rather than guessed. At eight, twenty forced contenders at one shop
// were refused busy in 19 runs out of 20 and fifteen contenders in 12 of 20; at sixteen all
// twenty commit in 20 of 20 with the highest attempt reached being 13, and twenty-four buys
// nothing more. Those numbers come from the real commit function driven against a model of
// one Mongo document calibrated to 4ms per transaction, not from a database - they are the
// case for the number, not proof of the guarantee.
const RETRY_ATTEMPTS = 16;
// The retry waits: a jittered, growing pause so contenders spread out instead of colliding
// in lockstep and exhausting together. The ceiling is small on purpose. The cost only lands
// on a contender that keeps losing: a seller's two or three requests pay tens of
// milliseconds, and the twenty-way storm measured 577-676ms end to end on mongod 7.0.14.
//
// What carries a storm is the attempt count, not this ceiling: on that run the twenty
// contenders sorted into a clean ladder of attempts 1 through 13, so the work is spread
// across rounds instead of piling up behind one longer pause. Reading a storm as a case for
// a bigger ceiling is the mistake to avoid here - the extra rounds are what absorb it.
const BACKOFF_BASE_MS = 4;
const BACKOFF_CEILING_MS = 40;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Full jitter over a growing window: a random pause in [0, ceiling). */
const backoffMsFor = (attempt: number): number => {
  const ceiling = Math.min(BACKOFF_CEILING_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.random() * ceiling;
};

/**
 * The pause before a retry, for the case that pins its shape: inside the window, growing,
 * capped, and not a constant. What it cannot pin is the effect, which only shows up between
 * processes - this process serializes its own requests and never contends with itself.
 */
export const withdrawalRetryDelayMsFor = (attempt: number): number => backoffMsFor(attempt);

/**
 * One commit at a time per shop, inside this process.
 *
 * A burst from one seller - a double click, two tabs, a client that retries - would
 * otherwise have every request collide on the hold document and spend its attempts telling
 * the others to come back later. Queueing them costs the few milliseconds the request ahead
 * takes and removes the collision entirely.
 *
 * This is not a correctness mechanism and must never be read as one: other processes do not
 * see this queue, and the hold document is what makes the cap true across them. It only
 * stops this process from competing with itself.
 *
 * Carry the consequence: in a deployment with several instances, one seller's burst splits
 * across them, this queue does not apply, and what is left is the hold document plus the
 * retry backoff below. Every case that measures the queue is therefore measuring one
 * process, and only the barrier case says anything about the other instances.
 */
const shopQueues = new Map<string, Promise<void>>();

const withShopQueue = async <T>(shopId: string, run: () => Promise<T>): Promise<T> => {
  const previous = shopQueues.get(shopId) ?? Promise.resolve();
  const result = previous.then(run, run);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  shopQueues.set(shopId, settled);
  try {
    return await result;
  } finally {
    // Nothing queued behind this one: drop the entry so the map does not grow per shop.
    if (shopQueues.get(shopId) === settled) shopQueues.delete(shopId);
  }
};

const isDuplicateKey = (error: any): boolean =>
  error?.code === "P2002" || error?.code === 11000;

/**
 * Mongo's write conflict, however it arrives: Prisma maps a transaction it aborted to
 * P2034, the driver reports 112 / "WriteConflict", and a conflict raised inside the
 * callback carries the label in its message. Any of them means the same thing - the
 * transaction wrote nothing and can be tried again against a fresh snapshot.
 */


export type WithdrawalCommitOutcome =
  | { ok: true; row: any; replay: boolean; attempts: number }
  | { ok: false; reason: "no-headroom"; pendingMinor: number; attempts: number }
  | { ok: false; reason: "busy"; attempts: number }
  // The key collided with a row that is not this shop's. Nothing of this shop's was
  // written, so the caller must refuse rather than report a replay.
  | { ok: false; reason: "key-conflict"; attempts: number }
  // The destination the row names is not open: still inside its hold, archived since the decision
  // read it, or gone. The message is the same sentence the decision and the screen use, composed
  // once, so a copy edit cannot make the refusal and the page disagree.
  | { ok: false; reason: "destination-closed"; message: string; attempts: number };

/**
 * A seam for the one case that has to prove the serialization point, and for nothing else.
 *
 * Two requests made by a test are usually offset by the round trip that creates the shop's
 * hold row, so the loser reads a pending total that already includes the winner and refuses
 * for the ordinary reason - which means deleting the bump below would not turn that case
 * red. `afterPendingRead` lets the case hold both transactions inside their snapshot until
 * each has read, which is the overlap the bump exists to resolve. Production passes no
 * hooks, so the callback is never installed there.
 */
export type WithdrawalCommitHooks = {
  afterPendingRead?: () => Promise<void>;
};

const pendingMinorFor = async (client: any, shopId: string): Promise<number> => {
  // Pending and approved: the set the wallet subtracts and the route's own pre-read uses.
  // Approval writes no debit, so an approved request is still money the shop cannot ask for
  // twice, and this read is the one the cap is enforced on inside the transaction. Both id
  // forms on the shop: a request this read cannot see is a request the cap does not count, so
  // the cap is too high and the payout commits against money already spoken for.
  const rows = await pendingRequestRowsFor(client, shopId, COUNTED_TOWARD_CAPS);
  // The total the cap is enforced on inside the transaction: a row whose amount was not read is not
  // a row for nothing, so it refuses rather than letting a second payout commit against money
  // already spoken for.
  return rows.reduce(
    (total: number, row: any) => total + rowAmountMinor(row?.amountMinor, "pendingMinorFor"),
    0,
  );
};

/** The shop's hold row, created once. A duplicate here is the row already existing. */
const ensureHold = async (client: any, shopId: string): Promise<void> => {
  try {
    await client.withdrawal_holds.create({ data: { shopId, serial: 0 } });
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  }
};

/**
 * Commit one request, or refuse it because the shop has no headroom left.
 *
 * `capMinor` is what the wallet says is available before this shop's pending requests are
 * taken off - the ceiling the pending total may not pass. `data` is the row
 * `decideWithdrawalRequest` built, including the idempotency key.
 */
export const commitWithdrawalRequest = async (
  data: Prisma.withdrawal_requestsUncheckedCreateInput,
  idempotencyKey: string,
  options: { shopId: string; capMinor: number },
  client: any = prisma,
  hooks: WithdrawalCommitHooks = {},
): Promise<WithdrawalCommitOutcome> => {
  const shopId = String(options.shopId);
  const capMinor = Math.round(Number(options.capMinor) || 0);
  const amountMinor = Math.round(Number(data.amountMinor) || 0);

  // A caller that supplies the hook is forcing the cross-process overlap itself, so the
  // in-process queue would hold it at the barrier waiting for a partner that is queued
  // behind it.
  const attempt = () =>
    commitWithRetries(data, idempotencyKey, { shopId, capMinor, amountMinor }, client, hooks);
  return hooks.afterPendingRead ? attempt() : withShopQueue(shopId, attempt);
};

const commitWithRetries = async (
  // Typed by the schema, not an open record: the withdrawal row this creates is the request a
  // seller is paid against.
  data: Prisma.withdrawal_requestsUncheckedCreateInput,
  idempotencyKey: string,
  options: { shopId: string; capMinor: number; amountMinor: number },
  client: any,
  hooks: WithdrawalCommitHooks,
): Promise<WithdrawalCommitOutcome> => {
  const { shopId, capMinor, amountMinor } = options;

  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    await ensureHold(client, shopId);
    try {
      return await client.$transaction(async (tx: Prisma.TransactionClient) => {
        // The read comes first, so this transaction's snapshot is taken before the bump.
        // That ordering is what makes the bump mean something: a commit that happened
        // after this snapshot changed the hold row, so the bump below cannot succeed, and
        // a bump that succeeds proves no other request committed since this read.
        const pendingMinor = await pendingMinorFor(tx, shopId);

        // The destination, read inside this transaction and refused here as well as in the
        // decision. The decision is the sentence the seller reads; this is the guarantee, because a
        // check the caller performs is a check a second caller can skip - and the destination-swap
        // defence is worth nothing if the one path that writes the row does not make it.
        //
        // It is read inside the snapshot on purpose: a destination archived or replaced between the
        // decision and this write is refused here, and the refusal is the same one the decision
        // gives rather than a second wording.
        const destination = await tx.seller_payout_methods.findFirst({
          where: { id: String(data.methodId), shopId },
          select: { payableAfter: true, archivedAt: true },
        });
        if (!destination) {
          return {
            ok: false as const,
            reason: "destination-closed" as const,
            message:
              "That payout destination is no longer available. Nothing was sent. Choose another destination.",
            attempts: attempt,
          };
        }
        if ((destination as any).archivedAt) {
          return {
            ok: false as const,
            reason: "destination-closed" as const,
            message:
              "That payout destination was removed. Nothing was sent. Choose another destination.",
            attempts: attempt,
          };
        }
        const cooling = coolingSentence({
          payableAfter: (destination as any).payableAfter ?? null,
          now: new Date(),
        });
        if (cooling) {
          return {
            ok: false as const,
            reason: "destination-closed" as const,
            message: cooling,
            attempts: attempt,
          };
        }

        if (hooks.afterPendingRead) await hooks.afterPendingRead();

        const bumped = await tx.withdrawal_holds.updateMany({
          where: { shopId },
          data: { serial: { increment: 1 } },
        });
        if (bumped?.count !== 1) {
          // The row was not there after ensureHold, or there is more than one because the
          // unique index is missing: try again rather than commit without the
          // serialization point.
          throw Object.assign(new Error("withdrawal hold row is not unique"), {
            retryable: true,
          });
        }

        if (pendingMinor + amountMinor > capMinor) {
          return { ok: false as const, reason: "no-headroom" as const, pendingMinor, attempts: attempt };
        }

        const row = await tx.withdrawal_requests.create({ data });
        return { ok: true as const, row, replay: false, attempts: attempt };
      });
    } catch (error: any) {
      // The same key from another request: the transaction wrote nothing, so answer with
      // the row that request wrote. Read it outside the aborted transaction, and read it by
      // (shop, key) - the pair the unique index is on - because the key is a value the
      // client chose and another shop may have chosen the same one.
      if (isDuplicateKey(error)) {
        const raced = await client.withdrawal_requests.findUnique({
          where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
        });
        if (raced) {
          // Second layer, kept because the composite index is a deploy step (prisma db
          // push): a database still carrying the old global index can hand this read a
          // row from another shop. Answering with it would be a cross-tenant read - that
          // shop's amount, currency, masked destination and status - delivered as a 200
          // telling the caller its request landed when nothing was written for it.
          if (String(raced.shopId) !== shopId) {
            return { ok: false, reason: "key-conflict", attempts: attempt };
          }
          return { ok: true, row: raced, replay: true, attempts: attempt };
        }
        // The index has not been pushed yet, so the collision can only have been against a
        // row this shop does not own. Read the bare key to tell that apart from a row that
        // vanished, and refuse either way: nothing of this shop's was written.
        const foreign = await client.withdrawal_requests.findFirst({
          where: { idempotencyKey },
        });
        if (foreign && String(foreign.shopId) !== shopId) {
          return { ok: false, reason: "key-conflict", attempts: attempt };
        }
        throw error;
      }
      if (error?.retryable === true || isWriteConflict(error)) {
        // Spread the contenders out: retrying immediately puts every loser back in the
        // same queue in the same order, so they collide again and exhaust together.
        if (attempt < RETRY_ATTEMPTS) await sleep(backoffMsFor(attempt));
        continue;
      }
      throw error;
    }
  }

  // Attempts exhausted. One plain read, outside the retry loop, so the seller hears the
  // useful thing: if the pending total genuinely refuses the amount, that is headroom and
  // not contention, and telling them "another request is being written" would send them to
  // retry a request that cannot succeed. Only a conflict that left the total unchanged is
  // reported as busy.
  const pendingMinor = await pendingMinorFor(client, shopId);
  if (pendingMinor + amountMinor > capMinor) {
    return { ok: false, reason: "no-headroom", pendingMinor, attempts: RETRY_ATTEMPTS };
  }
  // Loud, not silent: the caller refuses the request rather than guessing that it fits.
  return { ok: false, reason: "busy", attempts: RETRY_ATTEMPTS };
};

import prisma from "@packages/libs/prisma";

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

const RETRY_ATTEMPTS = 4;

const isDuplicateKey = (error: any): boolean =>
  error?.code === "P2002" || error?.code === 11000;

/**
 * Mongo's write conflict, however it arrives: Prisma maps a transaction it aborted to
 * P2034, the driver reports 112 / "WriteConflict", and a conflict raised inside the
 * callback carries the label in its message. Any of them means the same thing - the
 * transaction wrote nothing and can be tried again against a fresh snapshot.
 */
const isWriteConflict = (error: any): boolean =>
  error?.code === "P2034" ||
  error?.code === 112 ||
  error?.codeName === "WriteConflict" ||
  /writeconflict|write conflict|transienttransactionerror|deadlock/i.test(
    String(error?.message ?? ""),
  );

export type WithdrawalCommitOutcome =
  | { ok: true; row: any; replay: boolean }
  | { ok: false; reason: "no-headroom"; pendingMinor: number }
  | { ok: false; reason: "busy" };

const pendingMinorFor = async (client: any, shopId: string): Promise<number> => {
  const rows = await client.withdrawal_requests.findMany({
    where: { shopId, status: "pending" },
    select: { amountMinor: true },
  });
  return rows.reduce(
    (total: number, row: any) => total + Math.round(Number(row?.amountMinor) || 0),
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
  data: Record<string, unknown>,
  idempotencyKey: string,
  options: { shopId: string; capMinor: number },
  client: any = prisma,
): Promise<WithdrawalCommitOutcome> => {
  const shopId = String(options.shopId);
  const capMinor = Math.round(Number(options.capMinor) || 0);
  const amountMinor = Math.round(Number(data.amountMinor) || 0);

  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt += 1) {
    await ensureHold(client, shopId);
    try {
      return await client.$transaction(async (tx: any) => {
        const bumped = await tx.withdrawal_holds.updateMany({
          where: { shopId },
          data: { serial: { increment: 1 } },
        });
        if (bumped?.count !== 1) {
          // The row was not there after ensureHold: try again rather than commit without
          // the serialization point.
          throw Object.assign(new Error("withdrawal hold row missing"), { retryable: true });
        }

        const pendingMinor = await pendingMinorFor(tx, shopId);
        if (pendingMinor + amountMinor > capMinor) {
          return { ok: false as const, reason: "no-headroom" as const, pendingMinor };
        }

        const row = await tx.withdrawal_requests.create({ data });
        return { ok: true as const, row, replay: false };
      });
    } catch (error: any) {
      // The same key from another request: the transaction wrote nothing, so answer with
      // the row that request wrote. Read it outside the aborted transaction.
      if (isDuplicateKey(error)) {
        const raced = await client.withdrawal_requests.findUnique({
          where: { idempotencyKey },
        });
        if (raced) return { ok: true, row: raced, replay: true };
        throw error;
      }
      if (error?.retryable === true || isWriteConflict(error)) continue;
      throw error;
    }
  }

  // Loud, not silent: the caller refuses the request rather than guessing that it fits.
  return { ok: false, reason: "busy" };
};

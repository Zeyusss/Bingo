// One document per shop, written only so that two money movements on the same shop cannot
// both commit from the same snapshot.
//
// The race this closes: a payout reads the shop's balance inside its transaction and writes
// a debit; a refund's reversal reads the same balance in its own transaction and writes its
// own debit. They touch no common document - the payout writes `withdrawal_requests` and its
// ledger row, the reversal writes the order, the case and its ledger row - so Mongo sees two
// transactions over disjoint documents, both commit, and the shop is paid money the balance
// never held. This is write skew, and a read inside the transaction does not fix it on its
// own: the read is only as good as the snapshot it reads.
//
// So both transactions write this document. It holds no money and its counter means nothing;
// only the write matters. Mongo aborts the loser of two transactions that touch one document
// with a write conflict, and the loser retries against a fresh snapshot that includes the
// winner's rows - which is the whole point: the retry re-reads the balance and refuses.
//
// The ordering rule is the one `withdrawal-commit.ts` already carries: the reads come first,
// the bump second. A bump that succeeds then proves no other movement committed since this
// snapshot, because a commit that had would have written this document and the bump would
// have conflicted.
//
// Requires a replica set, as every transaction here does.
export const WALLET_LOCK_RETRY_ATTEMPTS = 16;
const BACKOFF_BASE_MS = 4;
const BACKOFF_CEILING_MS = 40;

/**
 * Mongo's write conflict, however it arrives.
 *
 * Measured on mongod 8.2.6 through Prisma 6.10.1, which is the shape that matters and the one
 * a guess gets wrong: a transaction that loses a document to another open transaction comes
 * back as "Transaction API error: Transaction with { txnNumber: N } has been aborted." with
 * code P2028 - not P2034, and with no "write conflict" anywhere in the message. The driver's
 * own forms (112 / "WriteConflict", the TransientTransactionError label) are kept because a
 * raw command or a future client version surfaces those instead, and P2034 because Prisma
 * documents it as the transaction-conflict code.
 */
export const isWriteConflict = (error: any): boolean =>
  error?.code === "P2034" ||
  error?.code === 112 ||
  error?.codeName === "WriteConflict" ||
  /writeconflict|write conflict|transienttransactionerror|deadlock|has been aborted/i.test(
    String(error?.message ?? ""),
  );

/** Full jitter over a growing window, so contenders spread instead of colliding in step. */
export const walletLockBackoffMsFor = (attempt: number): number => {
  const ceiling = Math.min(BACKOFF_CEILING_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.random() * ceiling;
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Take the shop's barrier, inside the caller's transaction.
 *
 * Called after the reads and before the writes, in every transactional money write on a shop.
 * The write is an upsert so the first movement on a shop and the millionth take the same path:
 * a create that lost a duplicate key would abort the transaction server-side even though the
 * client caught it, which is how the first cut of this lock refused every repeat payout.
 */
export const bumpWalletLock = async (tx: any, shopId: string): Promise<void> => {
  // Upsert, not update: the row may not exist yet on a shop's first movement, and a create
  // that loses to a duplicate key aborts the transaction even if the client catches it - so
  // the first movement and the millionth take the same path, and the write is the same write.
  // A missing unique index would let two rows exist; the bump still conflicts, and
  // `npx prisma db push` is what creates the index.
  const row = await tx.wallet_locks.upsert({
    where: { shopId: String(shopId) },
    create: { shopId: String(shopId), serial: 1 },
    update: { serial: { increment: 1 } },
  });
  // An upsert answers with the row it wrote, so this cannot fire; it is here so a driver that
  // ever answers null fails loudly instead of committing without the serialization point. It
  // does not promise a retry, because isWriteConflict does not match it and no caller retries it.
  if (!row) {
    throw new Error(`wallet lock row for shop ${shopId} could not be written`);
  }
};

/** True when the client can open a transaction: the only clients that cannot are test doubles. */
export const canTransact = (client: any): boolean => typeof client?.$transaction === "function";

export default { bumpWalletLock, isWriteConflict, walletLockBackoffMsFor, sleep, canTransact };

// The withdrawal cap is held by two unique indexes, and nothing else.
//
// The bump on the shop's `withdrawal_holds` row is the serialization point: two
// transactions that touch the same document cannot both commit. That only works
// while there is exactly ONE hold row per shop, and the unique index on `shopId`
// is what makes it one. Without it `ensureHold` writes a second row, the bump's
// updateMany matches more than one and every request retries to exhaustion, so the
// shop is refused busy for good - and by then the index cannot be built either,
// because the duplicates are already there.
//
// The idempotency guard is the second: `(shopId, idempotencyKey)` unique. The key
// is a value the client chooses, so a global key makes two shops collide, and the
// row a collision returns is the other shop's.
//
// Neither index is created by the image: the deploy runs `npx prisma db push`
// before the new image serves (DEPLOY.md), and that is a step a person performs.
// A service that boots without them looks healthy and pays the wrong seller, so
// both are checked as the service starts and a missing one stops it.
import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

const listIndexes = async (
  prisma: RawClient,
  collection: string,
  why = "The withdrawal cap needs the collection and its unique index",
): Promise<any[]> => {
  try {
    const answer: any = await prisma.$runCommandRaw({ listIndexes: collection });
    return answer?.cursor?.firstBatch ?? [];
  } catch (error) {
    throw new Error(
      `${collection} cannot be listed (${(error as Error)?.message ?? error}). ${why}; run \`npx prisma db push\` before starting the service.`,
      { cause: error },
    );
  }
};

// Matched by shape, not by name: what the cap needs is a unique key on exactly
// these fields, whatever `db push` or a person happened to call it. The dotted
// `shopId_1_idempotencyKey_1` form is what a hand-written createIndex produces; a
// pushed database carries `withdrawal_requests_shopId_idempotencyKey_key`.
const isUniqueOn = (fields: string[]) => (index: any) => {
  if (index?.unique !== true || !index?.key) return false;
  // A partial or sparse index does not cover every document, so it is not the key this
  // asserts. `partialFilterExpression` skips whatever the filter excludes, and `sparse: true`
  // skips every document missing the field - which on a unique key means the duplicates the
  // guard exists to refuse are exactly the ones it stops seeing. Both are shapes only a hand
  // can create, since `db push` cannot, which is how one reaches a boot check at all.
  if (index?.partialFilterExpression || index?.sparse === true) return false;
  const keyed = Object.keys(index.key);
  // The direction is not the column. `-1` is the same field in the other order, and a
  // hand-made descending index is a correct database: failing closed on one would stop the
  // service for a reason that is not true, which is the worse direction to be wrong in.
  return keyed.length === fields.length && fields.every((field) => Math.abs(index.key[field]) === 1);
};

/**
 * Throws unless the shop's hold row is unique on `shopId` and the requests are
 * unique on `(shopId, idempotencyKey)`. Returns the two index names it found.
 */
export const assertWithdrawalIndexes = async (
  prisma: RawClient,
): Promise<{ holds: string; requests: string }> => {
  const holdsIndexes = await listIndexes(prisma, "withdrawal_holds");
  const hold = holdsIndexes.find(isUniqueOn(["shopId"]));
  if (!hold) {
    const names = holdsIndexes.map((index) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `withdrawal_holds has no unique index on (shopId) - found ${names || "none"}. Without it a shop can hold more than one hold row, the cap's serialization point matches more than one document, and every withdrawal request for that shop is refused busy for good. Run \`npx prisma db push\` before starting the service.`,
    );
  }

  const requestIndexes = await listIndexes(prisma, "withdrawal_requests");
  const requests = requestIndexes.find(isUniqueOn(["shopId", "idempotencyKey"]));
  if (!requests) {
    const names = requestIndexes.map((index) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `withdrawal_requests has no unique index on (shopId, idempotencyKey) - found ${names || "none"}. Without it a key the client chose is unique across every shop: two shops that pick the same key collide, and the row a collision returns belongs to the other shop. Run \`npx prisma db push\` before starting the service.`,
    );
  }

  // The half state this check exists to catch: the composite is there and the old global
  // unique index on `idempotencyKey` alone was never dropped. The service boots healthy in
  // that state and shop B's key is refused 409 by the global index - the bug this branch
  // fixes, wearing a passing assertion. So any other unique index on the bare key fails too.
  const legacy = requestIndexes.find(
    (index: any) => index !== requests && isUniqueOn(["idempotencyKey"])(index),
  );
  if (legacy) {
    throw new IndexPrerequisiteError(
      `withdrawal_requests still carries a unique index on (idempotencyKey) alone (${String(legacy.name ?? "unnamed")}). With it in place the key a client chooses is unique across every shop, so a second shop picking the same key is refused although its request is legitimate. Run \`npx prisma db push\` so the schema drops it before starting the service.`,
    );
  }

  return { holds: String(hold.name ?? ""), requests: String(requests.name ?? "") };
};

/**
 * Throws unless `ledger_entries` carries a unique index on exactly `idempotencyKey`.
 * Returns the index name it found.
 *
 * Every money movement in the tree leans on that key: the seller ledger sync, the reversal a
 * refund or a chargeback writes, and the withdrawal debit all insert with a key that names
 * the movement, and the second insert of the same movement is refused by the database rather
 * than by a read that raced. The deploy creates the index (`npx prisma db push`), not the
 * image, so a database never pushed since the line existed boots and serves with the guard
 * absent.
 *
 * What that leaves open is narrow, which is exactly why it is easy to miss: the crash window
 * between the debit and the status update that records it. Paying a withdrawal claims the
 * status first, so an ordinary second pay is still stopped - but the retry after a lost
 * update inserts a second debit cleanly, and the shop is paid twice with nothing to refuse
 * it. Refusing to start is the cheap half of that trade.
 */
export const assertLedgerEntryIndex = async (prisma: RawClient): Promise<string> => {
  const indexes = await listIndexes(
    prisma,
    "ledger_entries",
    "The ledger's idempotency guard needs the collection and its unique index",
  );
  const unique = indexes.find(isUniqueOn(["idempotencyKey"]));
  if (!unique) {
    const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `ledger_entries has no unique index on (idempotencyKey) - found ${names || "none"}. Without it the second write of the same movement is inserted instead of refused, so the retry that follows a lost status update pays the shop a second time. Run \`npx prisma db push\` before starting the service.`,
    );
  }
  return String(unique.name ?? "");
};

/**
 * Throws unless `ledger_refusals` carries a unique index on exactly
 * `(orderId, movementKey, reason)`. Returns the index name it found.
 *
 * A refusal is the ledger saying it owes a movement and could not write it, and
 * `recordRefusal` answers a duplicate-key error by carrying on: the row is written once per
 * movement per reason, and every later pass that meets the same gap is absorbed by the key.
 * Without the index nothing absorbs it, so a sync that runs every few minutes appends the
 * same refusal on every pass. A shop with one stuck movement then fills the collection with
 * rows about it, a count of refusals stops meaning "movements that are stuck", and the list a
 * person works through keeps growing while they work through it.
 *
 * `reason` belongs in the key for the same reason: one movement can be refused for a second
 * reason later (the earning was unknown, then the chargeback amount was), and a key without
 * it would swallow the second one as a duplicate.
 *
 * The deploy creates the index (`npx prisma db push`), not the image, so a database never
 * pushed since the line existed boots healthy and serves with the guard absent - the same gap
 * the two assertions above close for the withdrawal cap and the ledger key.
 */
export const assertLedgerRefusalIndex = async (prisma: RawClient): Promise<string> => {
  const indexes = await listIndexes(
    prisma,
    "ledger_refusals",
    "The ledger's refusal record needs the collection and its unique index",
  );
  const unique = indexes.find(isUniqueOn(["orderId", "movementKey", "reason"]));
  if (!unique) {
    const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `ledger_refusals has no unique index on (orderId, movementKey, reason) - found ${names || "none"}. Without it one refused movement is recorded on every sync pass instead of once, so the collection stops being a list of what is stuck and becomes a log of how often it was noticed. Run \`npx prisma db push\` before starting the service.`,
    );
  }
  return String(unique.name ?? "");
};

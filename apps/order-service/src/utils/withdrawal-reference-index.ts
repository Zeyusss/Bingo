// One rail transfer is one request: the partial unique index Prisma cannot declare.
//
// `payoutReference` is the rail's own transaction id, typed by the admin from the rail's
// confirmation (the withdrawals page asks for it in a text field and posts what was typed).
// Nothing in the tree looks a request up by it, so before this index it was a comment rather
// than a key: one transfer could be recorded on two approved requests of the same shop, both
// rows read paid, the ledger carried two debits, the seller received one payment, and nothing
// anywhere could tell the two apart.
//
// Two shapes that look right are both wrong, and for the same reason twice:
//
// - `@@unique([shopId, payoutReference])` in the schema. MongoDB indexes a missing field as
//   null, so every unpaid request of a shop carries null and collides with the next one: the
//   shop could hold exactly one request that is not paid. Measured against a real server, the
//   second pending row is refused E11000 on `withdrawal_requests_shopId_payoutReference_key`.
// - A partial index declared in the schema. Prisma cannot express one, so `prisma db push`
//   never creates it, and a schema line that reads like a guard while producing no index is
//   worse than no line at all.
//
// So the index is created by `scripts/create-withdrawal-reference-index.mjs`, the way the
// open-case index is, and this is the boot check that stops the service serving without it.
// The matcher is its own rather than the shared one in withdrawal-index.ts: that one refuses a
// partial or sparse shape on purpose, because the keys it asserts cover every document, and
// this key covers only the documents that carry a reference.
import {
  WITHDRAWAL_REFERENCE_INDEX_NAME,
} from "../../../../scripts/lib/index-definition.js";
import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

/**
 * The name, from the module the create script reads it from: `scripts/lib/index-definition.js`
 * declares it once, so the script that builds the index and this check that refuses to serve
 * without it cannot come to disagree about what it is called.
 */
export const WITHDRAWAL_REFERENCE_INDEX = WITHDRAWAL_REFERENCE_INDEX_NAME;

/**
 * The filter the index has to carry, and the only one that works.
 *
 * `{ $gt: "" }` is what leaves every unpaid row out. BSON sorts a null and a missing field
 * below every string, so both are excluded and the many unpaid requests of one shop do not
 * collide on one key. An empty reference is excluded too, which is right: the pay decision
 * refuses one. `{ $exists: true }` would not do - an explicit null exists, and two of them in
 * one shop collide.
 *
 * `{ $type: "string" }` says the same thing more plainly and cannot be used, measured against
 * a real server: Prisma reads a `$`-prefixed key in a raw reply as a tagged value, so
 * `listIndexes` throws "Unknown tagged value" on a collection carrying an index whose filter
 * names `$type`. A boot check that cannot read the collection it asserts is worse than no
 * check, and `$gt: ""` is the same set of documents in a shape Prisma can read.
 */
const carriesAReference = (filter: any): boolean => {
  if (!filter || typeof filter !== "object") return false;
  const keys = Object.keys(filter);
  if (keys.length !== 1 || keys[0] !== "payoutReference") return false;
  const only = filter.payoutReference;
  if (!only || typeof only !== "object") return false;
  const operators = Object.keys(only);
  return operators.length === 1 && operators[0] === "$gt" && only.$gt === "";
};

// Matched by shape, not by name, so the script's name and a hand-written createIndex both
// pass. Direction is not part of it: both fields are compared for equality, so a descending
// key serves the guard the same and refusing one would stop a service over a database that is
// fine.
const isOneReferencePerShop = (index: any) => {
  if (index?.unique !== true || !index?.key) return false;
  if (index?.sparse === true) return false;
  const keyed = Object.keys(index.key);
  if (keyed.length !== 2) return false;
  const onBoth = ["shopId", "payoutReference"].every(
    (field) => Math.abs(Number(index.key[field])) === 1,
  );
  return onBoth && carriesAReference(index.partialFilterExpression);
};

/**
 * Throws unless `withdrawal_requests` carries a partial unique index on
 * `(shopId, payoutReference)` whose filter covers only the rows that carry a reference.
 * Returns the index name it found.
 */
export const assertWithdrawalReferenceIndex = async (prisma: RawClient): Promise<string> => {
  let answer: any;
  try {
    answer = await prisma.$runCommandRaw({ listIndexes: "withdrawal_requests" });
  } catch (error) {
    throw new Error(
      `withdrawal_requests cannot be listed (${(error as Error)?.message ?? error}). The rail's reference is a key on this collection and the deploy creates its index; run \`node scripts/create-withdrawal-reference-index.mjs\` before starting the service.`,
      { cause: error },
    );
  }
  const indexes = answer?.cursor?.firstBatch ?? [];
  const found = indexes.find(isOneReferencePerShop);
  if (!found) {
    const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `withdrawal_requests has no partial unique index on (shopId, payoutReference) over the rows that carry a reference - found ${names || "none"}. Without it one rail transfer can be recorded on two requests of a shop: both rows read paid, the ledger carries two debits, the seller received one payment, and nothing tells the two apart. Run \`node scripts/create-withdrawal-reference-index.mjs\` before starting the service.`,
    );
  }
  return String(found.name ?? "");
};

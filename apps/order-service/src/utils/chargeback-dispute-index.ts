// The dispute record is one row per order and dispute, and that is held by a unique index.
//
// The dispute handler writes the row with an upsert keyed on `(orderId, disputeId)`, and
// the seller ledger reads it to plan both chargeback arms. Without the unique index the
// upsert is a read followed by a create, so a redelivered `charge.dispute.created` and the
// original delivery can both find nothing and both insert: the order then carries two rows
// for one dispute, the ledger plans the same debit twice under the same key (the second
// refused, correctly), and a person reading the record cannot tell which row is the
// dispute's. The index is what makes "one row per dispute" a fact rather than a hope.
//
// The deploy creates it (`npx prisma db push`), not the image, so a database that was never
// pushed since the model existed boots healthy and serves with the guard absent. The order
// service already refuses to start without the indexes its money paths depend on, and this
// is the same kind of index and the same kind of gap.
import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

const listIndexes = async (prisma: RawClient, collection: string): Promise<any[]> => {
  try {
    const answer: any = await prisma.$runCommandRaw({ listIndexes: collection });
    return answer?.cursor?.firstBatch ?? [];
  } catch (error) {
    throw new Error(
      `${collection} cannot be listed (${(error as Error)?.message ?? error}). The dispute record needs the collection and its unique index; run \`npx prisma db push\` before starting the service.`,
      { cause: error },
    );
  }
};

// Matched by shape, not by name: what the record needs is a unique key on exactly these
// fields, whatever `db push` or a person happened to call it. A partial or sparse index is
// not that key, because it skips documents and the duplicates this refuses are among them.
const isUniqueOn = (fields: string[]) => (index: any) => {
  if (index?.unique !== true || !index?.key) return false;
  if (index?.partialFilterExpression || index?.sparse === true) return false;
  const keyed = Object.keys(index.key);
  return keyed.length === fields.length && fields.every((field) => Math.abs(index.key[field]) === 1);
};

/** Throws unless `chargeback_disputes` is unique on `(orderId, disputeId)`. Returns its name. */
export const assertChargebackDisputeIndex = async (prisma: RawClient): Promise<string> => {
  const indexes = await listIndexes(prisma, "chargeback_disputes");
  const unique = indexes.find(isUniqueOn(["orderId", "disputeId"]));
  if (!unique) {
    const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `chargeback_disputes has no unique index on (orderId, disputeId) - found ${names || "none"}. Without it the dispute handler's upsert is a read and then a create, so a redelivered dispute event inserts a second row for one dispute and the ledger's two chargeback arms are planned from an ambiguous record. Run \`npx prisma db push\` before starting the service.`,
    );
  }
  return String(unique.name ?? "");
};

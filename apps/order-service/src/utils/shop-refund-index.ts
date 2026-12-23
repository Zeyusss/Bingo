// The wallet's reserved-refund read leans on one index, and the deploy creates it.
//
// `reservedRefundHoldMinorForShop` asks for the orders of one shop in a refund state
// (seller-ledger-write.ts), and the wallet subtracts that figure from what a seller can ask
// for. `orders` carries `(shopId, createdAt)` and `(shopId, refundStatus)`; the read asks for
// the second pair. With only the first, Mongo still answers correctly - it walks the shop's
// orders and filters the status on each row - so the difference between the two states is
// invisible from outside: the figure is right, and it costs more every month the shop sells,
// on the page a seller opens before asking for money.
//
// `prisma db push` creates the index and the image does not, so a database never pushed since
// the line existed serves with the wider index and nothing says so. The three assertions in
// withdrawal-index.ts refuse to start for the same class of gap; this is the first of them
// that guards a read rather than a write, and it is here for the same reason - nobody finds
// out from the outside until a shop is large.
import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

// Matched by shape, not by name, so a pushed database and a hand-written createIndex both
// pass. Direction is not part of it: the query compares both fields for equality, so a
// descending key serves it the same, and refusing one would stop a service over a database
// that is fine. A partial or sparse index is refused: it skips documents, and the orders it
// skips are exactly the ones the read has to count.
const isKeyedOn = (fields: string[]) => (index: any) => {
  if (!index?.key) return false;
  if (index.partialFilterExpression || index.sparse === true) return false;
  const keyed = Object.keys(index.key);
  return keyed.length === fields.length && fields.every((field) => Math.abs(Number(index.key[field])) === 1);
};

/**
 * Throws unless `orders` carries an index on exactly `(shopId, refundStatus)`. Returns the
 * index name it found.
 */
export const assertShopRefundIndex = async (prisma: RawClient): Promise<string> => {
  let answer: any;
  try {
    answer = await prisma.$runCommandRaw({ listIndexes: "orders" });
  } catch (error) {
    throw new Error(
      `orders cannot be listed (${(error as Error)?.message ?? error}). The wallet's reserved-refund read needs its (shopId, refundStatus) index; run \`npx prisma db push\` before starting the service.`,
      { cause: error },
    );
  }
  const indexes = answer?.cursor?.firstBatch ?? [];
  const found = indexes.find(isKeyedOn(["shopId", "refundStatus"]));
  if (!found) {
    const names = indexes.map((index: any) => index?.name).filter(Boolean).join(", ");
    throw new IndexPrerequisiteError(
      `orders has no index on (shopId, refundStatus) - found ${names || "none"}. The wallet's reserved-refund read then walks the shop's orders through the (shopId, createdAt) index and filters the status row by row, and a database carrying neither walks the collection: the figure a seller sees before asking for money gets slower with every month the shop sells. Run \`npx prisma db push\` before starting the service.`,
    );
  }
  return String(found.name ?? "");
};

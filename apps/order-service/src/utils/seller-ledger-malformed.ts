import prisma from "@packages/libs/prisma";
import { SELLER_LEDGER_ACCOUNT } from "@packages/utils/seller-ledger";
import { isConversionFailure } from "./conversion-failure";

/**
 * Finding the ledger rows Prisma cannot convert.
 *
 * `ledger_entries.createdAt` is required, so a row written without one makes any read that
 * selects the column throw `P2032`. The column cannot be filtered on to exclude it (the
 * generated filter is `DateTimeFilter`, not nullable), so the only way to find the row is a
 * read that does not select the column at all, and then a bisection to say which of the ids
 * it is.
 *
 * This lives apart from both the writer and the gap read so each can use it without
 * importing the other.
 */

/**
 * A row the wallet's read cannot convert, named rather than thrown.
 *
 * `ledger_entries.createdAt` is required in the schema, and the generated filter is
 * `DateTimeFilter`, so "rows where this required column holds a value" is not expressible in
 * Prisma at all - `{ createdAt: null }` and `{ createdAt: { not: null } }` both fail to type
 * check. A row written without one therefore cannot be kept out of the result by narrowing;
 * it can only be found after a read has failed on it, which is what this does.
 *
 * The search costs one id-only read per 200 rows, plus a bisection within the chunk that
 * failed, and nothing at all on a healthy ledger: it grows with the shop's ledger, not with
 * the log of it. A raw command would be one query, and it is what this would be
 * if the shape could be run and verified against a database; until it can, the typed calls
 * are the ones this tree can prove.
 */
export const MALFORMED_ROW_SAMPLE = 20;

// The predicate moved to `conversion-failure.ts` when the case sweep needed the same answer, and
// it is re-exported here so every wallet caller keeps its one import. Two copies of "is Prisma
// refusing to convert this" is how a guard comes to disagree with the read it guards.
export { isConversionFailure };

export type LedgerGap = { count: number; ids: string[] };

export const findLedgerRowsWithoutCreatedAt = async (
  shopId: string,
  client: any = prisma,
): Promise<LedgerGap> => {
  const where = { account: SELLER_LEDGER_ACCOUNT, shopId };
  // Every id, without the column that cannot convert: this read cannot fail on the row it is
  // looking for, which is the whole reason it comes first.
  const ids = ((await client.ledger_entries.findMany({ where, select: { id: true } })) as { id: string }[]).map(
    (row) => row.id,
  );
  const bad: string[] = [];
  const probe = async (chunk: string[]): Promise<void> => {
    if (chunk.length === 0) return;
    try {
      await client.ledger_entries.findMany({ where: { ...where, id: { in: chunk } }, select: { id: true, createdAt: true } });
    } catch (error) {
      if (!isConversionFailure(error)) throw error;
      if (chunk.length === 1) {
        bad.push(chunk[0]);
        return;
      }
      const half = Math.ceil(chunk.length / 2);
      await probe(chunk.slice(0, half));
      await probe(chunk.slice(half));
    }
  };
  // Chunks of 200 keep the healthy case to a handful of reads; the bisection above narrows a
  // chunk that failed to the rows themselves.
  for (let i = 0; i < ids.length; i += 200) await probe(ids.slice(i, i + 200));
  // Every id, not a sample: the caller that re-reads the ledger excludes these, and a sample
  // would leave the rest of them in the result to fail the same way a second time. Reporting
  // slices its own sample; the exclusion needs the whole set.
  return { count: bad.length, ids: bad };
};

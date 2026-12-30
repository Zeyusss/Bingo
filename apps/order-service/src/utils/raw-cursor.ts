import type { Prisma } from "@prisma/client";

/**
 * The documents a `$runCommandRaw` cursor answered with, as a list.
 *
 * The command's result is `Prisma.JsonValue`, so the cursor and its batches are a union until
 * something narrows them. Under the `any` these two callers used to take, `res?.cursor?.firstBatch`
 * compiled and nothing proved the result was shaped that way; this reads the shape instead of
 * asserting it. A result that is not an object, or a cursor that is not an object, answers an empty
 * list - the same answer both callers give a failed lookup.
 *
 * One function for both, because the two callers were a copy of each other: the absent-counter read
 * that used to sit in `stock-reservation.ts` and `absentCounters` in `stock-reconcile.ts` ask Mongo
 * the same question and read the same answer out of it.
 *
 * `fieldIsAbsent` below is the second thing this file holds for the same reason. It was two copies
 * of one read - one in `stock-reservation.ts`, one in `coupon-usage-reconcile.ts` - and the copy in
 * the coupon file took its client as `any`, so the census that looks for untyped clients could not
 * see it: that walk reads the parameter's name (`tx`) rather than its type. One copy, typed, and
 * both callers import it.
 */
export const rawCursorBatch = (result: Prisma.JsonValue): Prisma.JsonArray => {
  const cursor =
    typeof result === "object" && result !== null && !Array.isArray(result)
      ? (result as Prisma.JsonObject).cursor
      : null;
  if (typeof cursor !== "object" || cursor === null || Array.isArray(cursor)) return [];
  const batches = cursor as Prisma.JsonObject;
  if (Array.isArray(batches.firstBatch)) return batches.firstBatch;
  if (Array.isArray(batches.nextBatch)) return batches.nextBatch;
  return [];
};

/**
 * Whether a document's field is absent, asked of Mongo rather than through Prisma.
 *
 * Prisma cannot filter on an absent field: it reads a missing `usedCount` or `reservedStock` as 0
 * and matches a filter on 0 against nothing, so the compare-and-set can never reach that row. Both
 * callers ask the collection directly, and both used to carry their own copy of this - one typed,
 * one taking its client as `any`, which is why the census that looks for untyped clients never saw
 * the second one: it reads the parameter's name and not its type. This is the one copy, typed
 * against the client both callers hold. A transaction client is what the stock path has inside its
 * own transaction, and a PrismaClient satisfies it.
 *
 * A failed lookup answers false. The caller logs the ordinary miss rather than reading an unreadable
 * provider as an absent field, which would make a row look unwritable when it is only unreadable.
 */
export const fieldIsAbsent = async (
  tx: Prisma.TransactionClient,
  collection: "products" | "discount_codes",
  id: string,
  field: "reservedStock" | "usedCount",
): Promise<boolean> => {
  try {
    const res = await tx.$runCommandRaw({
      find: collection,
      filter: { _id: { $oid: id }, [field]: null },
      projection: { _id: 1 },
      batchSize: 1,
    });
    return rawCursorBatch(res).length > 0;
  } catch {
    return false;
  }
};

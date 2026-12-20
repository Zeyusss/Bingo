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
 * One function for both, because the two callers were a copy of each other: `counterIsAbsent` in
 * `stock-reservation.ts` and `absentCounters` in `stock-reconcile.ts` ask Mongo the same question
 * about an absent counter and read the same answer out of it.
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

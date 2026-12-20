// The double every spec needs once a read goes through `readOrderCases`.
//
// `readOrderCases` (packages/utils/order-case-rows.ts) reads a Mongo aggregation rather than a
// typed `findFirst`: the `orderId` column is `String @db.ObjectId`, and a raw insert can leave a
// plain string where the typed filter expects an ObjectId. So the pipeline asks for BOTH forms -
// `orderIdEitherType` returns `{ $in: [{ $oid: id }, id] }` - and a spec that answers `findFirst`
// no longer feeds the code at all.
//
// That mismatch has now broken three specs in one night, each with its own `order_cases` double
// built by hand. The failure mode is a crash rather than a wrong answer: `aggregateRaw is not a
// function`, thrown from the read, which is louder than a miss and buries the assertion the spec
// was making. This module is the one double, so the next read change is one edit here.
//
// It refuses a pipeline that is not the both-types read rather than answering it: a double that
// quietly answers any query is a double that can pass for the wrong reason.
import { orderIdEitherType } from "@packages/utils/order-case-rows";

/** The id a row carries, whichever type it holds. */
const idOf = (value: unknown): string => {
  if (value && typeof value === "object" && "$oid" in (value as Record<string, unknown>)) {
    return String((value as Record<string, unknown>).$oid);
  }
  return String(value ?? "");
};

/**
 * An `order_cases` member that answers `readOrderCases` from a list of rows.
 *
 * Rows are returned in the shape the aggregation hands back - `_id` as `{ $oid }` - because the
 * read parses the engine's encoding back into the shape a Prisma read would have returned, and a
 * double that pre-parsed them would skip that step.
 */
export const orderCasesAggregateDouble = (rows: readonly Record<string, any>[] = []) =>
  jest.fn(async ({ pipeline }: any) => {
    const arms = pipeline?.[0]?.$match?.orderId?.$in;
    if (!Array.isArray(arms)) {
      throw new Error(
        `order_cases.aggregateRaw: this is not readOrderCases's both-types pipeline: ${JSON.stringify(pipeline)}`,
      );
    }
    const wanted = arms.map(idOf);
    return rows
      .filter((row) => wanted.includes(idOf(row.orderId)))
      .map((row) => ({ ...row, _id: { $oid: String(row.id ?? row._id ?? "") } }));
  });

/**
 * The member itself, for a spec that spreads its own `order_cases` double: `{ ...otherMethods,
 * aggregateRaw: orderCasesAggregateDouble(rows) }`.
 *
 * The pipeline a spec should expect is `orderIdEitherType(orderId)`; a spec that pins it can
 * compare against that helper rather than a literal, and this double refuses anything else.
 */
export const orderCasesAggregateFor = orderCasesAggregateDouble;

/** The pipeline `readOrderCases` sends, for a spec that wants to assert it. */
export const readOrderCasesPipeline = (orderId: string) => [
  { $match: { orderId: orderIdEitherType(orderId) } },
  { $sort: { _id: -1 } },
];

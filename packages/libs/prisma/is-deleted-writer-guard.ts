// A create on a collection whose `isDeleted` is optional has to write the field.
//
// `products.isDeleted` and `shops.isDeleted` are `Boolean?` in the schema, so a document can
// exist without the column at all - and on Mongo a field that was never written is absent, not
// null. Every read that asks `{ isDeleted: false }` matches only the rows that carry it, and
// there is no filter that matches absent for a required Boolean on this client:
// `packages/libs/mongo/unset.ts:34-40` carries the measured table and defines
// `notDeletedOptional` for exactly these two models. The read side is closed there and by the
// optional-column gate; this file is the write side.
//
// Prisma applies `@default(false)`, so a create that omits the field still stores it - which is
// why a database measurement finds no absent row outside fixtures while the calls never name the
// column. That default is the wrong thing to lean on: it is applied by this client only, so a
// restored document, a hand repair or an insert from outside the app does not get it. The one
// place the consequence was already met works around it by hand, in a comment rather than a
// guard: `apps/order-service/src/utils/shops-without-a-live-destination.ts:131-137` reads every
// shop and filters in memory, because `{ isDeleted: false }` would have hidden almost all of
// them.
//
// `null` and absent are one hazard spelled two ways, and the guard refuses both: a null matches
// neither `{ isDeleted: false }` nor `{ isDeleted: true }`, so a document carrying it is as
// invisible to every filtered read as one that never carried the column. A caller who writes
// `null` deliberately is not being pedantic about a different state - it is the same row, and it
// is refused for the same reason.
//
// So a create names the field. The honest limit: nothing in the tree produces an absent row
// today - there are three creates on these two models (`products.ts:115`, `seller.ts:291` and
// the slug-retry at `:300`) and all three were relying on the default - so this is a guard
// against the next writer, not a repair of the current ones. The repair for rows that are
// already absent is the backfill `unset.ts` names and which has not been run.
export const DELETION_FLAG_WRITTEN_MODELS = ["products", "shops"] as const;

export type DeletionFlagWrittenModel = (typeof DELETION_FLAG_WRITTEN_MODELS)[number];

/** A create that did not say whether the row is deleted. */
export class DeletionFlagNotWrittenError extends Error {
  readonly model: string;
  readonly field = "isDeleted";
  readonly guardedModels: readonly string[];

  constructor(model: string) {
    super(
      `${model}.create did not write isDeleted. ` +
        `isDeleted is an optional Boolean on ${DELETION_FLAG_WRITTEN_MODELS.join(" and ")}, ` +
        `so a document created without it matches no { isDeleted: false } filter and every read ` +
        `that filters on it skips the row. Write isDeleted: false (or true for a soft delete) in ` +
        `this create.`,
    );
    this.name = "DeletionFlagNotWrittenError";
    this.model = model;
    this.guardedModels = DELETION_FLAG_WRITTEN_MODELS;
  }
}

/**
 * Refuse a create whose data does not carry `isDeleted` as a boolean.
 *
 * Pure, and exported on its own, because the wiring below is one line in a client that every
 * test mocks: the refusal has to be assertable without a database.
 */
export const assertDeletionFlagIsWritten = (model: string, data: unknown): void => {
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length === 0) return;
  for (const row of rows) {
    const value = (row as Record<string, unknown> | null | undefined)?.isDeleted;
    // Absent and null are the same hazard, so both are refused: `null` matches neither
    // `{ isDeleted: false }` nor `{ isDeleted: true }`, which is an absent row spelled out.
    if (typeof value !== "boolean") throw new DeletionFlagNotWrittenError(model);
  }
};

// The handler Prisma calls for a guarded create. `args` and `query` are typed loosely on
// purpose: the extension is handed to `$extends`, whose parameter type is generic over the
// client, and a precise signature here would be a second copy of Prisma's generics that the
// next schema change breaks. What matters is the two lines inside it.
/* eslint-disable @typescript-eslint/no-explicit-any */
const guardedCreate = (model: string) => async ({ args, query }: any) => {
  assertDeletionFlagIsWritten(model, args?.data);
  return query(args);
};
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * The Prisma client extension that applies the refusal to both models.
 *
 * Exported as a value rather than inlined at the client so a test can drive the same handler the
 * client gets; a second copy of the rule in the spec would be a test of itself.
 */
export const isDeletedWriterGuard = {
  name: "is-deleted-writer-guard",
  query: {
    products: { create: guardedCreate("products") },
    shops: { create: guardedCreate("shops") },
  },
};

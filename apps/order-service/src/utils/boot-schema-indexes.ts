// The unique indexes the schema declares, checked against the database's own answer at boot.
//
// `boot-index-report.ts` refuses to start the service without nine indexes, and each of the nine is
// there because someone remembered it: the coupon usage guard, the two the withdrawal cap needs,
// the ledger pair, the chargeback record, the orders refund read, the two partial uniques a script
// creates. The schema declares more than that - 43 unique indexes at the commit this was written -
// and an index the deploy never created is exactly as absent as one of the nine would be, with the
// difference that nobody is watching for it. A schema change that adds a unique guard and skips
// `prisma db push` boots green today unless it happens to be one of the nine, and every write that
// relied on the guard succeeds where it should have been refused.
//
// So this reads the uniques from Prisma's own generated metadata - the same client the code runs
// against - rather than from a list a person maintains. A model gains a `@unique` in `schema.prisma`
// and this refuses the boot until the push has run, with nobody having to remember anything.
//
// SCOPE IS THE WHOLE SCHEMA, DELIBERATELY. One `schema.prisma`, one database and one `db push` serve
// every service here, so an index the push did not create is this deploy's problem whichever
// collection it sits on. Scoping it to the models `orders` can reach by relation was measured and is
// wrong in both directions: seven of the nine indexes above are on collections with no relation to
// `orders`, and the closure pulls in the blog, carts and wishlists, which this service never writes.
//
// WHAT IT COMPARES, AND WHAT IT DOES NOT. The key pattern and the unique flag, and never the name: a
// declared unique that exists under a name the push did not choose is still the index, and a name
// match on different keys is not. The partial filter is not compared because the schema declares
// none - the two partial uniques in this database are created by scripts, not by the push, and the
// nine probes above keep that half. Sparse is not compared either: this check answers "did the push
// run", not "is the index byte-for-byte what the schema would build", and the guards where the exact
// shape is the point are the ones the nine probes already compare in full.
import { Prisma } from "@prisma/client";
import { IndexPrerequisiteError } from "./boot-index-report";

type RawClient = { $runCommandRaw: (command: any) => PromiseLike<any> };

export type DeclaredUniqueIndex = {
  /** The Prisma model, for the refusal's sentence. */
  model: string;
  /** The collection it lands in. */
  collection: string;
  /** The key pattern as Mongo stores it: field to direction. */
  key: Record<string, number>;
  /** The fields, in the schema's order, for the sentence. */
  fields: string[];
};

/**
 * Mongo's own answer for a collection that does not exist: `listIndexes` errors rather than
 * answering empty, because creating an index is what creates the collection. On a database the push
 * has never run against, that error IS the missing index - so it refuses the boot with a sentence
 * about the absent collection, and it is not the generic "could not read" arm below, which stops
 * the boot with its own error because a check that could not run has proved nothing.
 */
const isAbsentNamespace = (error: any): boolean =>
  error?.code === 26 ||
  error?.code === "26" ||
  /ns not found|NamespaceNotFound/i.test(String(error?.message ?? error ?? ""));

const dbNameOf = (model: any, fieldName: string): string => {
  const field = model.fields.find((one: any) => one.name === fieldName);
  return field?.dbName ?? fieldName;
};

/**
 * Every unique index the schema declares, read from the generated client's metadata.
 *
 * A field marked `@unique` is one single-field index; a `@@unique([a, b])` is one composite. The
 * `_id` index is not here: every collection has one whether the push ran or not, so it can never be
 * the index a deploy forgot. It is skipped by `isId` rather than by trusting the generated client not
 * to also mark it `isUnique` - that is a fact about one Prisma version, and this check should not
 * change its answer when the client is upgraded.
 *
 * Throws when the metadata cannot be read at all. That is a check that cannot run, and a boot that
 * passed on it would be the defect one layer down.
 */
export const declaredUniqueIndexes = (models?: any[]): DeclaredUniqueIndex[] => {
  const datamodel = models ?? (Prisma as any).dmmf?.datamodel?.models;
  if (!Array.isArray(datamodel) || datamodel.length === 0) {
    throw new Error(
      "the Prisma schema metadata is not readable in this build, so the boot cannot check the database against it. Run `npx prisma generate` in the image, and do not start the service on a schema it cannot read.",
    );
  }
  const declared: DeclaredUniqueIndex[] = [];
  for (const model of datamodel) {
    const collection = model.dbName ?? model.name;
    for (const field of model.fields) {
      // The primary key is not a declared unique, whatever the client says about it this version.
      if (field.isId) continue;
      if (!field.isUnique) continue;
      const name = dbNameOf(model, field.name);
      declared.push({ model: model.name, collection, key: { [name]: 1 }, fields: [name] });
    }
    for (const unique of model.uniqueIndexes ?? []) {
      const fields = (unique.fields ?? []).map((name: string) => dbNameOf(model, name));
      if (fields.length === 0) continue;
      const key: Record<string, number> = {};
      for (const name of fields) key[name] = 1;
      declared.push({ model: model.name, collection, key, fields });
    }
  }
  return declared;
};

/**
 * True when `stored` is the index `expected` declares: the same key pattern, in the same order, and
 * unique. The name is not compared, on purpose - see the header.
 */
const sameDeclaredIndex = (stored: any, expected: DeclaredUniqueIndex): boolean => {
  if (!stored) return false;
  const canonical = (key: any) =>
    Object.entries(key ?? {})
      .map(([field, direction]) => [String(field), Number(direction)] as [string, number])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (JSON.stringify(canonical(stored.key)) !== JSON.stringify(canonical(expected.key))) return false;
  return stored.unique === true;
};

/**
 * Throws unless every unique index the schema declares exists on its collection. Returns the line
 * the boot logs when they all do.
 *
 * One `listIndexes` per collection, not per index: a collection with four declared uniques is read
 * once, and a collection with none is not read at all.
 */
export const assertSchemaUniqueIndexes = async (
  prisma: RawClient,
  declared: DeclaredUniqueIndex[] = declaredUniqueIndexes(),
): Promise<string> => {
  const byCollection = new Map<string, DeclaredUniqueIndex[]>();
  for (const index of declared) {
    const list = byCollection.get(index.collection) ?? [];
    list.push(index);
    byCollection.set(index.collection, list);
  }

  const missing: string[] = [];
  for (const [collection, indexes] of byCollection) {
    let answer: any;
    try {
      answer = await prisma.$runCommandRaw({ listIndexes: collection });
    } catch (error) {
      if (isAbsentNamespace(error)) {
        throw new IndexPrerequisiteError(
          `${collection} does not exist in this database. It is created by the first index the push builds for it, so a database without this collection is one \`npx prisma db push\` has not run against. Run the push before starting the service.`,
        );
      }
      // Not a missing index: the check could not run, and a boot that passed on that would be the
      // same defect one layer down. The gather rethrows this unchanged and the service stops.
      throw new Error(
        `${collection} could not be listed (${(error as Error)?.message ?? error}), so the schema's unique indexes could not be checked against this database. A boot that cannot check is refused rather than passed.`,
        { cause: error },
      );
    }
    const stored = answer?.cursor?.firstBatch ?? [];
    for (const expected of indexes) {
      if (stored.some((one: any) => sameDeclaredIndex(one, expected))) continue;
      missing.push(
        `${collection} { ${expected.fields.join(", ")} } unique (Prisma model ${expected.model})`,
      );
    }
  }

  if (missing.length > 0) {
    throw new IndexPrerequisiteError(
      [
        `${missing.length} of the ${declared.length} unique indexes the schema declares are not in this database. They are created by \`npx prisma db push\`, which has not run against it: without them a write that relied on the guard succeeds where it should have been refused, and nothing else in this service notices.`,
        "",
        ...missing.map((line) => `- ${line}`),
      ].join("\n"),
    );
  }
  return `${declared.length} unique index(es) across ${byCollection.size} collection(s) match the schema`;
};

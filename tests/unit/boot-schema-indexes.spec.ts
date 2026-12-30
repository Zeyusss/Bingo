// The boot's check of the schema's own unique indexes, against the database's own answer.
//
// The nine probes in `main.ts` assert the indexes a person remembered. The schema declares far more
// than nine, and an index the deploy never created is as absent as one of the nine would be, with
// nobody watching for it - so the check derives them from Prisma's metadata instead of a list.
jest.mock("@prisma/client", () => {
  const actual = jest.requireActual("@prisma/client");
  return actual;
});

import {
  assertSchemaUniqueIndexes,
  declaredUniqueIndexes,
  type DeclaredUniqueIndex,
} from "../../apps/order-service/src/utils/boot-schema-indexes";
import { IndexPrerequisiteError } from "../../apps/order-service/src/utils/boot-index-report";

const stored = (key: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  key,
  unique: true,
  name: "whatever_the_push_called_it",
  ...extra,
});

/** A client that answers `listIndexes` from a map, and records what it was asked. */
const client = (byCollection: Record<string, any>) => {
  const calls: string[] = [];
  return {
    calls,
    $runCommandRaw: async (command: any) => {
      calls.push(String(command?.listIndexes));
      const answer = byCollection[command?.listIndexes];
      if (answer instanceof Error) throw answer;
      return { cursor: { firstBatch: answer ?? [] } };
    },
  };
};

/** Every declared index present, under names the push chose rather than the schema's. */
const everything = (declared: DeclaredUniqueIndex[]): Record<string, any> => {
  const byCollection: Record<string, any> = {};
  for (const index of declared) {
    const list: any[] = byCollection[index.collection] ?? [];
    list.push(stored(index.key));
    byCollection[index.collection] = list;
  }
  return byCollection;
};

describe("the uniques the schema declares, derived rather than listed", () => {
  it("reads them from Prisma's metadata, composites included, and never the id index", () => {
    const declared = declaredUniqueIndexes();

    // The shape the row is about: the schema declares far more than the nine the boot names.
    expect(declared.length).toBeGreaterThan(9);
    // A field marked @unique is one single-field index.
    expect(declared).toContainEqual(
      expect.objectContaining({ model: "users", collection: "users", key: { email: 1 }, fields: ["email"] }),
    );
    // Two @unique fields on one model are two indexes, not one.
    expect(declared.filter((one) => one.collection === "sellers").map((one) => one.fields.join("+")).sort())
      .toEqual(["email", "phone_number"]);
    // A @@unique is one composite index, in the schema's field order.
    expect(declared).toContainEqual(
      expect.objectContaining({ model: "orders", collection: "orders", key: { sessionId: 1, shopId: 1 } }),
    );
    // `_id` is the primary key, not a declared unique: every collection has one without a push.
    expect(declared.some((one) => Object.keys(one.key).includes("_id"))).toBe(false);
  });

  it("skips the id field by name, not by trusting the client not to mark it unique", () => {
    // Today's client marks `@id` without `isUnique`, which is why the case above passes without this
    // filter. That is one Prisma version's answer, so the filter is measured on a model that says
    // both: a client that started marking `_id` unique would otherwise refuse every boot on an index
    // that no push creates.
    const declared = declaredUniqueIndexes([
      {
        name: "Thing",
        dbName: "things",
        fields: [
          { name: "_id", isId: true, isUnique: true },
          { name: "slug", isUnique: true },
        ],
        uniqueIndexes: [],
      },
    ]);

    expect(declared.map((one) => one.fields.join("+"))).toEqual(["slug"]);
  });

  it("refuses when the metadata cannot be read at all, instead of checking nothing", () => {
    // The arm that decides whether the check ran. Returning an empty list here would answer
    // "0 unique index(es) across 0 collection(s)", pass the boot, and leave every other case in this
    // file green: the schema's uniques would go unchecked and nothing would say so.
    expect(() => declaredUniqueIndexes([])).toThrow(/not readable/);
  });
});

describe("the boot's refusal", () => {
  it("passes when every declared index is there, and says how many it checked", async () => {
    const declared = declaredUniqueIndexes();
    const fake = client(everything(declared));

    const line = await assertSchemaUniqueIndexes(fake as any, declared);

    expect(line).toContain(`${declared.length} unique index(es)`);
    // One read per collection, not one per index.
    expect(fake.calls.length).toBe(new Set(declared.map((one) => one.collection)).size);
  });

  it("refuses when one declared index is absent, and names the collection, the key and the model", async () => {
    const declared = declaredUniqueIndexes();
    const byCollection = everything(declared);
    // A schema change that added a unique guard and never ran the push.
    byCollection.sellers = (byCollection.sellers as any[]).filter((one: any) => !("phone_number" in one.key));

    const fake = client(byCollection);
    const failure = await assertSchemaUniqueIndexes(fake as any, declared).catch((error) => error);

    expect(failure).toBeInstanceOf(IndexPrerequisiteError);
    expect(String(failure.message)).toContain("sellers { phone_number } unique (Prisma model sellers)");
    expect(String(failure.message)).toContain("npx prisma db push");
  });

  it("reads a collection that does not exist as the missing index, not as a failed instrument", async () => {
    // On a database the push has never run against, `listIndexes` errors for a collection the push
    // would have created. That is the missing index in its plainest form, and the sentence says so
    // rather than sending a person to look for a broken connection.
    const declared = declaredUniqueIndexes();
    const byCollection = everything(declared);
    byCollection.users = Object.assign(new Error("ns not found"), { code: 26 });

    const failure = await assertSchemaUniqueIndexes(client(byCollection) as any, declared).catch((e) => e);

    expect(failure).toBeInstanceOf(IndexPrerequisiteError);
    expect(String(failure.message)).toContain("users does not exist in this database");
    expect(String(failure.message)).toContain("npx prisma db push");
    expect(String(failure.message)).not.toContain("could not be listed");
  });

  it("refuses the boot with its own error when the check cannot run at all", async () => {
    // A connection refused is not a missing index. It is a check that could not run, and a boot that
    // passed on it would be the same defect one layer down - so it is rethrown as itself, and the
    // gather stops the service with that error rather than reporting a schema that is fine.
    const declared = declaredUniqueIndexes();
    const byCollection = everything(declared);
    byCollection.users = new Error("connect ECONNREFUSED 127.0.0.1:27017");

    const failure = await assertSchemaUniqueIndexes(client(byCollection) as any, declared).catch((e) => e);

    expect(failure).not.toBeInstanceOf(IndexPrerequisiteError);
    expect(String(failure.message)).toContain("users could not be listed");
    expect(String(failure.message)).toContain("ECONNREFUSED");
  });

  it("matches on the key pattern and the unique flag, never on the name", async () => {
    const declared: DeclaredUniqueIndex[] = [
      { model: "orders", collection: "orders", key: { sessionId: 1, shopId: 1 }, fields: ["sessionId", "shopId"] },
    ];

    // The push chose its own name: still the index.
    const renamed = client({
      orders: [stored({ sessionId: 1, shopId: 1 }, { name: "orders_sessionId_shopId_key" })],
    });
    await expect(assertSchemaUniqueIndexes(renamed as any, declared)).resolves.toContain("1 unique index");

    // The right name on the wrong keys: not the index, and a name comparison would have passed it.
    const wrongKeys = client({
      orders: [stored({ shopId: 1 }, { name: "orders_sessionId_shopId_key" })],
    });
    await expect(assertSchemaUniqueIndexes(wrongKeys as any, declared)).rejects.toBeInstanceOf(
      IndexPrerequisiteError,
    );

    // The right keys, not unique: the guard is absent however the index is named.
    const notUnique = client({
      orders: [stored({ sessionId: 1, shopId: 1 }, { unique: false })],
    });
    await expect(assertSchemaUniqueIndexes(notUnique as any, declared)).rejects.toBeInstanceOf(
      IndexPrerequisiteError,
    );
  });

  it("does not read a collection the schema declares no unique on", async () => {
    const fake = client({ orders: [stored({ sessionId: 1, shopId: 1 })] });

    await assertSchemaUniqueIndexes(fake as any, [
      { model: "orders", collection: "orders", key: { sessionId: 1, shopId: 1 }, fields: ["sessionId", "shopId"] },
    ]);

    expect(fake.calls).toEqual(["orders"]);
  });
});

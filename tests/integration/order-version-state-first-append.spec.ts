// The first append on a row that carries no version is where a row could come out of its own write
// still versionless - the state the whole seq-heal exists to work around.
//
// Prisma's `{ increment: 1 }` compiles to a pipeline `$set` of `$add`, and `$add` on a missing or
// null field yields null: the update matches one row, modifies one row, throws nothing, and the row
// still holds no version afterwards. That is why the move is a raw `findAndModify` whose `$set` is
// `$add: [{ $ifNull: ["$stateVersion", 0] }, 1]` (see `advanceVersion`), which cannot produce a null
// whatever the field holds.
//
// These cases are the two entries into that state, because they arrive by different routes and a
// fixture built from a row the schema allows would only ever show one of them: an absent field (a row
// written before the column existed) and an explicit BSON null (a row the old increment left behind).
// Each is run twice - straight through the writer, and inside the transaction the call sites use -
// because the incident was in the transactional path.
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { PrismaClient } from "@prisma/client";
import { recordOrderEvent, withOrderEvent } from "../../apps/order-service/src/utils/order-events";

const PLACEHOLDER_URL = "mongodb://127.0.0.1:1/bingo_test";
process.env.DATABASE_URL = process.env.DATABASE_URL ?? PLACEHOLDER_URL;

let mongod: MongoMemoryReplSet | undefined;
let prisma: PrismaClient;
jest.setTimeout(180000);

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const url = new URL(mongod.getUri());
  url.pathname = "/order_versionless_probe";
  prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
}, 180000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

const raw = (command: any) => (prisma as any).$runCommandRaw(command);

const seed = async (id: string, withVersion: "absent" | "null") => {
  const doc: any = { _id: { $oid: id }, status: "Paid", isDeleted: false };
  if (withVersion === "null") doc.stateVersion = null;
  await raw({ insert: "orders", documents: [doc] });
};

const row = async (id: string) => {
  const answer: any = await raw({ find: "orders", filter: { _id: { $oid: id } }, limit: 1 });
  return answer?.cursor?.firstBatch?.[0] ?? null;
};

// The writer now refuses a handle that is not an interactive transaction, so the straight-through
// pair this file used to run asserts the refusal instead. It is the same question asked from the
// other side: the incident was a version that moved on a client whose event committed separately,
// and what the code does about that now is decline to move the version at all. The transactional
// pair below is the positive half, and it is the half the call sites actually take.
for (const shape of ["absent", "null"] as const) {
  it(`a direct append on a row whose stateVersion is ${shape} is refused, and the row keeps no version`, async () => {
    const id = shape === "absent" ? "0123456789abcdef01234a01" : "0123456789abcdef01234a02";
    await seed(id, shape);
    const before = await row(id);
    // The premise: the row really carries no version to start from.
    expect(before.stateVersion ?? null).toBeNull();
    await expect(
      recordOrderEvent(
        prisma as any,
        { orderId: id, kind: "packed", actorType: "seller", discriminator: `probe-${id}`, at: new Date("2026-12-15T10:00:00Z") } as any,
        { where: { id }, data: { deliveryStatus: "Packed" } },
      ),
    ).rejects.toThrow(/not an interactive transaction/);
    const after = await row(id);
    // The version did not move and no event was appended. The column write the caller asked for did
    // land, and that is the point rather than an accident: this call had no transaction to roll it
    // back, which is exactly the state the refusal exists to stop being the normal case.
    expect(after.stateVersion ?? null).toBeNull();
    // The third of the damage, and the one a person would see: the writer claims the column at
    // order-events.ts:444 and only then calls advanceVersion at :486, so on a root client the status
    // the caller asked for is committed before the refusal arrives. Pinned here because the comment
    // above states it and a refusal moved earlier in the writer would make the sentence false with
    // nothing red.
    expect(after.deliveryStatus).toBe("Packed");
    const events: any = await raw({ find: "order_events", filter: { orderId: id }, limit: 5 });
    expect((events?.cursor?.firstBatch ?? []).length).toBe(0);
  });
}

for (const shape of ["absent", "null"] as const) {
  it(`first append inside a transaction on a row whose stateVersion is ${shape} leaves a version`, async () => {
    const id = shape === "absent" ? "0123456789abcdef01234a11" : "0123456789abcdef01234a12";
    await seed(id, shape);
    expect((await row(id)).stateVersion ?? null).toBeNull();
    const result = await withOrderEvent(
      prisma as any,
      { orderId: id, kind: "packed", actorType: "seller", discriminator: `probe-tx-${id}`, at: new Date("2026-12-15T10:00:00Z") } as any,
      { where: { id }, data: { deliveryStatus: "Packed" } },
    );
    const after = await row(id);
    expect(result).toEqual({ count: 1, seq: 1 });
    expect(after.stateVersion).toBe(1);
  });
}

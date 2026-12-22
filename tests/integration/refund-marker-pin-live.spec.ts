// The settled marker's pin, against a real replica set.
//
// Every write that raises `refundSettledMinor` computes its increment from a figure it read a
// moment earlier, and pins that figure in the where clause so a settlement that lands in the gap
// makes the write match nothing instead of incrementing a column that has already moved. The unit
// suite proves the clause is in the write and that a double honours it; it cannot prove what the
// clause does to a real document, because a double answers whatever it is asked. Two things only a
// store can answer, and both have cost us before:
//
//   - a marker that really moved between the read and the write makes the write match nothing,
//     and the row keeps the newer figure rather than the one this write computed;
//   - absent and explicit null are different documents to this filter. `sameNumberAsRead` answers
//     an absent column with an OR over null and `isSet: false`, and an `unset()`-shaped clause
//     that admitted an explicit null once let a write close a row something else had nulled. The
//     pair below - absent pinned to null lands, absent pinned to a number refuses - is the pair
//     that pins the distinction; a single case either way would pass with the wrong shape restored.
//     Prisma reads an absent column back as null, so a client-side assertion cannot tell the two
//     apart: the refusal case asserts the field's absence on the raw document, and a version of it
//     written through the client would be the one case in this file that proves nothing.
//
// What it does not do: it does not drive two concurrent open transactions. That would test Mongo's
// write-conflict behaviour rather than the pin, and the pin exists for the window a transaction
// cannot cover - the read happens outside it, on the sweep, and the write opens after another
// writer has committed. The sequence here is that window, reproduced deterministically: read,
// commit elsewhere, write with the pin.
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { PrismaClient } from "@prisma/client";
import { sameNumberAsRead } from "../../apps/order-service/src/utils/order-refund-record";

// The repository's own guard, because this file names a database itself.
const { assertTestDatabase } = require("../support/test-database");

let mongod: MongoMemoryReplSet | undefined;
let prisma: PrismaClient;
jest.setTimeout(180000);

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const url = new URL(mongod.getUri());
  url.pathname = "/bingo_test_refund_marker_pin";
  assertTestDatabase(url.toString(), "tests/integration/refund-marker-pin-live.spec.ts");
  prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
}, 180000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

// Written raw so a row with the column absent can exist at all: the schema would not let a create
// leave it out.
const seed = async (id: string, doc: Record<string, unknown>) => {
  await (prisma as any).$runCommandRaw({
    insert: "orders",
    documents: [{ _id: { $oid: id }, stateVersion: 0, status: "Cancelled", isDeleted: false, ...doc }],
  });
};

const markerOf = async (id: string) =>
  (await prisma.orders.findUnique({ where: { id }, select: { refundSettledMinor: true } }))?.refundSettledMinor;

describe("the settled marker's pin", () => {
  it("refuses the write when the marker moved between the read and the write", async () => {
    const id = "000000000000000000000001";
    await seed(id, { refundSettledMinor: 0 });
    const read = await prisma.orders.findUnique({
      where: { id },
      select: { refundSettledMinor: true },
    });
    // The settlement that lands in the window, committed before this write opens.
    await prisma.orders.updateMany({ where: { id }, data: { refundSettledMinor: 5000 } });

    const written = await prisma.orders.updateMany({
      where: { id, AND: [sameNumberAsRead("refundSettledMinor", read?.refundSettledMinor ?? null)] },
      data: { refundSettledMinor: 8000 },
    });

    expect(written.count).toBe(0);
    expect(await markerOf(id)).toBe(5000);
  });

  it("without the pin the same sequence overwrites the figure that settled under it", async () => {
    const id = "000000000000000000000002";
    await seed(id, { refundSettledMinor: 0 });
    const read = await prisma.orders.findUnique({
      where: { id },
      select: { refundSettledMinor: true },
    });
    await prisma.orders.updateMany({ where: { id }, data: { refundSettledMinor: 5000 } });

    // The same write with the pin taken out: it matches on the id alone.
    const written = await prisma.orders.updateMany({
      where: { id },
      data: { refundSettledMinor: 8000 },
    });

    expect(read?.refundSettledMinor).toBe(0);
    expect(written.count).toBe(1);
    // The 5,000 that settled in the window is not on the row any more.
    expect(await markerOf(id)).toBe(8000);
  });

  it("matches a row whose column is absent when the pin was read as null", async () => {
    const id = "000000000000000000000003";
    await seed(id, {});
    const read = await prisma.orders.findUnique({
      where: { id },
      select: { refundSettledMinor: true },
    });
    expect(read?.refundSettledMinor ?? null).toBeNull();

    const written = await prisma.orders.updateMany({
      where: { id, AND: [sameNumberAsRead("refundSettledMinor", read?.refundSettledMinor ?? null)] },
      data: { refundSettledMinor: 8000 },
    });

    expect(written.count).toBe(1);
    expect(await markerOf(id)).toBe(8000);
  });

  it("refuses a row whose column is absent when the pin names a number", async () => {
    const id = "000000000000000000000004";
    await seed(id, {});

    const written = await prisma.orders.updateMany({
      where: { id, AND: [sameNumberAsRead("refundSettledMinor", 0)] },
      data: { refundSettledMinor: 8000 },
    });

    expect(written.count).toBe(0);
    // Read raw, because Prisma hands an absent column back as null and the point of this case is
    // that the document never carried the field: the filter is what has to tell the two apart.
    const found = await (prisma as any).$runCommandRaw({
      find: "orders",
      filter: { _id: { $oid: id } },
      limit: 1,
    });
    const doc = found?.cursor?.firstBatch?.[0];
    expect(doc).toBeTruthy();
    expect(Object.prototype.hasOwnProperty.call(doc, "refundSettledMinor")).toBe(false);
  });

  it("matches a row that carries an explicit null", async () => {
    const id = "000000000000000000000005";
    await seed(id, { refundSettledMinor: null });

    const written = await prisma.orders.updateMany({
      where: { id, AND: [sameNumberAsRead("refundSettledMinor", null)] },
      data: { refundSettledMinor: 8000 },
    });

    expect(written.count).toBe(1);
    expect(await markerOf(id)).toBe(8000);
  });
});

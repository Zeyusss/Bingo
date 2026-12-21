// The repair pass's two wheres, against a real client and a real replica set.
//
// The pass decides which rows it may touch by filter, and a filter is the one thing a stub cannot refuse: the earlier
// head of row 2054 wrote `isSet` on a list filter and a `null` filter on a required `String[]`, both of which this
// client rejects, and every unit gate stayed green because the doubles answered whatever they were asked. So these
// cases assert what each where selects on real documents, and the negatives matter as much as the selections:
//
//   - the repair where selects a stamped row that names a dispute, and nothing else;
//   - the orphan where selects a figure with no ids and no dispute id, and must not select a legacy loss (a figure,
//     an absent list and the dispute it belongs to) nor a row that names a dispute;
//   - a won dispute never reaches the repair path at all, which is the state filter's job and is pinned one layer up
//     in tests/unit/dispute-stamp-sweep.spec.ts.
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { PrismaClient } from "@prisma/client";
import {
  chargebackLossOrphanFigureWhere,
  chargebackLossRepairWhere,
} from "../../apps/order-service/src/utils/dispute-stamp-sweep";

// The repository's own guard, because this file names a database itself.
const { assertTestDatabase } = require("../support/test-database");

process.env.DATABASE_URL = process.env.DATABASE_URL ?? "mongodb://127.0.0.1:1/bingo_test";

const NOW = new Date("2026-12-16T00:00:00.000Z");
let mongod: MongoMemoryReplSet | undefined;
let prisma: PrismaClient;
jest.setTimeout(180000);

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const url = new URL(mongod.getUri());
  url.pathname = "/bingo_test_chargeback_repair";
  assertTestDatabase(url.toString(), "tests/integration/chargeback-loss-repair-where-live.spec.ts");
  prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
}, 180000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

const raw = (command: any) => (prisma as any).$runCommandRaw(command);

// Written raw so the shapes a crash and an old deploy leave behind can exist at all: the schema would not let a row
// with an absent list or an explicit null through its own create.
const seed = async (id: string, doc: Record<string, unknown>) => {
  await raw({
    insert: "orders",
    documents: [{ _id: { $oid: id }, stateVersion: 0, status: "Paid", isDeleted: false, ...doc }],
  });
};

const idsOf = async (where: Record<string, unknown>) => {
  const rows = (await prisma.orders.findMany({ where: where as any, select: { id: true } })) as Array<{ id: string }>;
  return rows.map((row) => row.id.slice(-2)).sort();
};

const STAMPED = { needsReconciliationAt: { $date: NOW.toISOString() } };

beforeAll(async () => {
  await seed("0123456789abcdef01234f01", { chargebackLossIds: ["dp_1"], ...STAMPED });
  await seed("0123456789abcdef01234f02", { chargebackLossIds: [], ...STAMPED });
  await seed("0123456789abcdef01234f03", { ...STAMPED });
  // A legacy loss, in the shape the win arm leaves: an EMPTY list, a figure, a date, and the dispute it belongs to.
  // The empty list is the point - an absent one matches no list filter at all, so it would be excluded by the ids
  // clause and the dispute-id clause would never be exercised.
  await seed("0123456789abcdef01234f04", {
    chargebackLossIds: [],
    chargebackLostMinor: 15000,
    chargebackLostAt: { $date: NOW.toISOString() },
    chargebackDisputeId: "dp_1",
    ...STAMPED,
  });
  // The same row before the ids column existed: absent list, same figure and dispute. Excluded twice over, which is
  // why it cannot be the case that pins the dispute-id clause.
  await seed("0123456789abcdef01234f07", {
    chargebackLostMinor: 15000,
    chargebackLostAt: { $date: NOW.toISOString() },
    chargebackDisputeId: "dp_1",
    ...STAMPED,
  });
  // A row naming a dispute that was never stamped: a later arm is still working on it.
  await seed("0123456789abcdef01234f08", { chargebackLossIds: ["dp_4"] });
  // And one that is deleted, which no pass should be repairing.
  await seed("0123456789abcdef01234f09", { chargebackLossIds: ["dp_5"], isDeleted: true, ...STAMPED });
  // A deleted row in the ORPHAN shape: the orphan where's own `isDeleted` clause needs a row of its own, because the
  // repair where's deleted row is excluded by clauses this one does not have.
  await seed("0123456789abcdef01234f0a", {
    chargebackLossIds: [],
    chargebackLostMinor: 25000,
    chargebackLostAt: { $date: NOW.toISOString() },
    chargebackDisputeId: null,
    isDeleted: true,
    ...STAMPED,
  });
  // A figure with nothing naming it: the shape a win leaves when it dies before its recompute.
  await seed("0123456789abcdef01234f05", {
    chargebackLossIds: [],
    chargebackLostMinor: 25000,
    chargebackLostAt: { $date: NOW.toISOString() },
    chargebackDisputeId: null,
    ...STAMPED,
  });
  // A figure whose list names a dispute: not an orphan, whatever the figure says.
  await seed("0123456789abcdef01234f06", {
    chargebackLossIds: ["dp_2"],
    chargebackLostMinor: 25000,
    chargebackLostAt: { $date: NOW.toISOString() },
    chargebackDisputeId: null,
    ...STAMPED,
  });
});

it("selects a stamped, live row that names a dispute, and only that", async () => {
  // 01 and 06 name a dispute and are stamped. 02 names nothing, 03 has no list, 04 and 07 are legacy losses with no
  // ids, 08 names a dispute but carries no stamp, and 09 is deleted. Each exclusion is a clause of the where, and
  // each has its own seeded row so removing a clause reds this case rather than passing quietly.
  expect(await idsOf(chargebackLossRepairWhere() as any)).toEqual(["01", "06"]);
});

it("selects a figure with no ids and no dispute id, and leaves every legacy loss alone", async () => {
  // 05 is the orphan. 04 is a legacy loss with an EMPTY list and a dispute id - the shape that pins the dispute-id
  // clause, because the ids clause alone would select it. 07 is the same row with an absent list, which the ids clause
  // excludes by itself. 06 names a dispute, so it is not an orphan. 0a is an orphan that is deleted: the only row that
  // exercises this where's own `isDeleted` clause.
  expect(await idsOf(chargebackLossOrphanFigureWhere() as any)).toEqual(["05"]);
});

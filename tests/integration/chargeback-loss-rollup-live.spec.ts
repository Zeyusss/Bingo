// The rollup's where clause, against a real client and a real replica set.
//
// Why this file exists: the guard on the figure write is a claim about what this schema accepts, and a
// stub cannot refuse an argument. A branch that Prisma rejects - `isSet` on a list filter, or a `null`
// filter on a required `String[]` - passed every unit gate, because the doubles answered whatever they
// were asked and the assertion compared the query object back to itself. On the ordinary single-dispute
// win that branch threw PrismaClientValidationError inside `updateMany`, after the stamp had already
// committed, so the decision stayed pending and the sweep retried it forever.
//
// So these cases assert outcomes on real documents, not the shape of the where: what each of the four
// shapes on `chargebackLossIds` does when the rollup runs against it. A case that pinned the query object
// would be the fault it is here to catch.
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { PrismaClient } from "@prisma/client";
import { chargebackDisputeKeyOf } from "@packages/utils/seller-ledger";
import { recomputeChargebackLoss } from "../../apps/order-service/src/utils/chargeback-loss-rollup";

// The repository's own guard, because this file names a database itself: the name has to say it is a
// test database before anything is written to it. `scripts/check-test-database-guard.js` fails a spec
// that assigns DATABASE_URL a literal or clears rows without calling this.
const { assertTestDatabase } = require("../support/test-database");

process.env.DATABASE_URL = process.env.DATABASE_URL ?? "mongodb://127.0.0.1:1/bingo_test";

const NOW = new Date("2026-12-16T00:00:00.000Z");
let mongod: MongoMemoryReplSet | undefined;
let prisma: PrismaClient;
jest.setTimeout(180000);

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const url = new URL(mongod.getUri());
  // A name carrying the word test, and the guard refuses any other: a suite that empties collections
  // may only run against one, and the name is the only thing in a connection string that says what the
  // database is for.
  url.pathname = "/bingo_test_chargeback_rollup";
  assertTestDatabase(url.toString(), "tests/integration/chargeback-loss-rollup-live.spec.ts");
  prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
}, 180000);

afterAll(async () => {
  await prisma?.$disconnect();
  await mongod?.stop();
});

const raw = (command: any) => (prisma as any).$runCommandRaw(command);

const seedOrder = async (id: string, shape: "empty" | "absent" | "null" | "one") => {
  const doc: any = {
    _id: { $oid: id },
    // A raw insert is the one create site the schema default cannot reach.
    stateVersion: 0,
    status: "Paid",
    isDeleted: false,
    chargebackLostMinor: 25000,
    chargebackLostAt: { $date: NOW.toISOString() },
    chargebackDisputeId: "dp_1",
  };
  if (shape === "empty") doc.chargebackLossIds = [];
  if (shape === "null") doc.chargebackLossIds = null;
  if (shape === "one") doc.chargebackLossIds = ["dp_1"];
  await raw({ insert: "orders", documents: [doc] });
  // The debits the sum is derived from, under the keys the ledger already uses.
  for (const disputeId of ["dp_1", "dp_2"]) {
    await prisma.ledger_entries.create({
      data: {
        idempotencyKey: chargebackDisputeKeyOf(id, disputeId),
        amountMinor: disputeId === "dp_1" ? 15000 : 9000,
        direction: "debit",
        shopId: "0123456789abcdef01234c01",
        account: "seller",
        currency: "egp",
        entryType: "chargeback_loss",
      } as any,
    } as any);
  }
};

const stored = async (id: string) => {
  const answer: any = await raw({ find: "orders", filter: { _id: { $oid: id } }, limit: 1 });
  return answer?.cursor?.firstBatch?.[0] ?? null;
};

const ids = (...values: string[]) => values;

it("clears a row that names nothing, because that is the win that took the last loss off", async () => {
  const id = "0123456789abcdef01234b01";
  await seedOrder(id, "empty");

  // The empty array is the one shape this branch can name, and `emptyIsAFact` is what a decided arm that
  // read the column passes: the row has legitimately emptied and the figure it carries is stale.
  const outcome = await recomputeChargebackLoss(prisma as any, {
    orderId: id,
    ids: ids(),
    now: NOW,
    clearWhenNoIds: true,
    emptyIsAFact: true,
  });

  expect(outcome).toBe("cleared");
  const row = await stored(id);
  expect(row.chargebackLostMinor).toBeNull();
  expect(row.chargebackLostAt).toBeNull();
  expect(row.chargebackDisputeId).toBeNull();
});

for (const shape of ["absent", "null"] as const) {
  it(`keeps the figure on a row whose column is ${shape}, rather than writing over it`, async () => {
    const id = shape === "absent" ? "0123456789abcdef01234b02" : "0123456789abcdef01234b03";
    await seedOrder(id, shape);

    // Neither shape matches `equals: []`, and neither is something this schema can filter on. This is the
    // shape a win on another dispute leaves behind: the arm scoped its own clear to `chargebackDisputeId`,
    // so a loss belonging to a different dispute reaches the rollup untouched. It misses, the re-read reads
    // nothing, and the call answers `no-ids` and keeps the figure - which is the answer, not `stale`: the
    // row is not moving, it simply cannot be named. An explicit null cannot be written through this client
    // at all; a document written outside it can carry one, and it reads the same way.
    const outcome = await recomputeChargebackLoss(prisma as any, {
      orderId: id,
      ids: ids(),
      now: NOW,
      clearWhenNoIds: true,
      emptyIsAFact: true,
    });

    expect(outcome).toBe("no-ids");
    const row = await stored(id);
    expect(row.chargebackLostMinor).toBe(25000);
    expect(row.chargebackDisputeId).toBe("dp_1");
  });
}

it("writes the sum when the row still names what was summed", async () => {
  const id = "0123456789abcdef01234b04";
  await seedOrder(id, "one");

  const outcome = await recomputeChargebackLoss(prisma as any, {
    orderId: id,
    ids: ids("dp_1"),
    now: NOW,
  });

  expect(outcome).toBe("written");
  const row = await stored(id);
  expect(row.chargebackLostMinor).toBe(15000);
});

it("never lands a figure computed from a list the row does not name", async () => {
  const id = "0123456789abcdef01234b05";
  await seedOrder(id, "one");

  // The row names dp_1 (15000) and this call summed dp_2 (9000). The guarded write misses, the call
  // re-reads, and what it writes is the figure the row deserves - dp_1's own sum - never 9000 and never
  // the 24000 the stale list would have produced. That is what the guard buys: the write that lands is
  // the one whose list was still on the row.
  const outcome = await recomputeChargebackLoss(prisma as any, {
    orderId: id,
    ids: ids("dp_2"),
    now: NOW,
  });

  expect(outcome).toBe("written");
  const row = await stored(id);
  expect(row.chargebackLostMinor).toBe(15000);
});

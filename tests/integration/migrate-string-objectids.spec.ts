// What the ObjectId migration does to the rows the guard finds.
//
// The guard reports; this converts. The three things a data migration has to prove are that the
// report writes nothing, that the write lands and is recorded, and that it can be undone - so the
// cases are those three, plus the row it must refuse: a string pointing at a document that is not
// there. Turning that into a well-typed reference to nothing would make it look correct, which is
// worse than a value that is obviously wrong.
//
// It runs the script as its own process against the same test database, the way a deploy runs it.
import { spawnSync } from "child_process";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import type { Prisma } from "@prisma/client";

// The shared guard every integration suite gets reads this before any hook runs; the real server's
// URL replaces it in beforeAll, before the client is loaded.
// A placeholder for the shared guard, which reads DATABASE_URL before any hook runs. The sentinel
// is how beforeAll tells "somebody gave me a database" from "this is my own placeholder".
const PLACEHOLDER_URL = "mongodb://127.0.0.1:1/bingo_test";
process.env.DATABASE_URL = process.env.DATABASE_URL ?? PLACEHOLDER_URL;

// A single-node replica set, started here rather than assumed: the script's raw writes and the
// update pipeline need a real server, and a suite that only runs in CI is a suite that has run
// nowhere until CI happens to agree with you.
let mongod: MongoMemoryReplSet | undefined;
let prisma: typeof import("@packages/libs/prisma").default;

const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const ORDER_ID = "0123456789abcdef0123456a";
const CONVERTIBLE_CASE_ID = "0123456789abcdef0123456b";
const ORPHAN_CASE_ID = "0123456789abcdef0123456c";
const ORPHAN_ORDER_ID = "0123456789abcdef0123456d";

const runMigration = (...args: string[]) =>
  spawnSync(process.execPath, ["scripts/migrate-string-objectids.mjs", ...args], {
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    encoding: "utf8",
  });

// `$runCommandRaw` takes an InputJsonObject: a command document made of JSON values. Typing the
// helper as `Record<string, unknown>` let a call pass anything and only failed here, at the one
// call site, so the parameter carries the client's own type instead.
const raw = (command: Prisma.InputJsonObject) => prisma.$runCommandRaw(command);

// Every describe that needs the order creates it. The first describe deletes it in its afterAll,
// so a later describe that only seeded case rows pointing at it was seeding orphans: its cases
// skipped every row and passed for a reason unrelated to what they were testing. An upsert rather
// than an insert, because two describes can both want it and a duplicate _id would fail a describe
// whose cases have nothing to do with that row.
const insertOrder = () =>
  raw({
    update: "orders",
    updates: [
      {
        q: { _id: { $oid: ORDER_ID } },
        u: { $set: { orderNumber: "ORD-MIGRATION", isDeleted: false } },
        upsert: true,
        multi: false,
      },
    ],
  });

const insertCase = (caseId: string, orderId: string) =>
  raw({
    insert: "order_cases",
    documents: [
      {
        _id: { $oid: caseId },
        // The shape under test: a plain string in a column declared @db.ObjectId.
        orderId,
        helpRequestId: { $oid: caseId },
        userId: { $oid: ORDER_ID },
        shopId: { $oid: ORDER_ID },
        status: "open",
        type: "other",
        openedAt: { $date: "2026-12-14T00:00:00.000Z" },
        updatedAt: { $date: "2026-12-14T00:00:00.000Z" },
      },
    ],
  });

const caseRow = async (caseId: string) => {
  const answer: any = await raw({
    find: "order_cases",
    filter: { _id: { $oid: caseId } },
    limit: 1,
  });
  return answer?.cursor?.firstBatch?.[0] ?? null;
};

const clean = async () => {
  await raw({
    delete: "order_cases",
    deletes: [{ q: { _id: { $in: [{ $oid: CONVERTIBLE_CASE_ID }, { $oid: ORPHAN_CASE_ID }] } }, limit: 0 }],
  });
  await raw({ delete: "orders", deletes: [{ q: { _id: { $oid: ORDER_ID } }, limit: 0 }] });
  await raw({
    delete: "objectid_migration_backups",
    deletes: [
      {
        q: { rowId: { $in: [{ $oid: CONVERTIBLE_CASE_ID }, { $oid: ORPHAN_CASE_ID }] } },
        limit: 0,
      },
    ],
  });
};

describe("the string-ObjectId migration", () => {
  beforeAll(async () => {
    // The environment wins when it names a database. CI's e2e flows job starts its own replica set
    // and exports MONGO_TEST_URL, and starting a second one on top of it is what that job failed
    // on: MongoMemoryReplSet never came up, the client sat in server selection for the full 120
    // seconds, and five cases failed with a topology error that reads as a broken database rather
    // than as a harness that did not need to start a server. Locally there is nothing to reuse, so
    // this starts one.
    const provided = process.env.MONGO_TEST_URL ?? (process.env.DATABASE_URL !== PLACEHOLDER_URL ? process.env.DATABASE_URL : undefined);
    if (provided) {
      process.env.DATABASE_URL = provided;
    } else {
      mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
      process.env.DATABASE_URL = mongod.getUri("bingo_test");
    }
    // The shared guard ran before this hook and saw the placeholder; the real URL is checked the
    // way it wants - a database whose name carries the marker - before anything is written.
    assertTestDatabase(process.env.DATABASE_URL, "objectid migration test");
    prisma = require("@packages/libs/prisma").default;
    await clean();
    await insertOrder();
    await insertCase(CONVERTIBLE_CASE_ID, ORDER_ID);
    // A string pointing at an order that does not exist: the row this must not touch.
    await insertCase(ORPHAN_CASE_ID, ORPHAN_ORDER_ID);
  }, 180000);

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    await prisma.$disconnect();
    await mongod?.stop();
  });

  it("reports what it would do and writes nothing without --apply", async () => {
    const run = runMigration();
    expect(run.stdout).toContain(CONVERTIBLE_CASE_ID);
    expect(run.stdout).toContain("convert");
    expect(run.stdout).toContain(ORPHAN_CASE_ID);
    expect(run.stdout).toContain("skip");
    // The row is still a string: a report that changed something is not a report.
    const before = await caseRow(CONVERTIBLE_CASE_ID);
    expect(typeof before.orderId).toBe("string");
  });

  it("converts the row whose order exists and records the original", async () => {
    const run = runMigration("--apply");
    expect(run.status).toBe(0);
    const after = await caseRow(CONVERTIBLE_CASE_ID);
    expect(typeof after.orderId).toBe("object");
    expect(after.orderId.$oid).toBe(ORDER_ID);
    const backups: any = await raw({
      find: "objectid_migration_backups",
      filter: { rowId: { $oid: CONVERTIBLE_CASE_ID }, revertedAt: null },
      limit: 1,
    });
    expect(backups?.cursor?.firstBatch?.[0]?.originalValue).toBe(ORDER_ID);
  });

  it("leaves the row whose order does not exist exactly as it was", async () => {
    const orphan = await caseRow(ORPHAN_CASE_ID);
    expect(typeof orphan.orderId).toBe("string");
    expect(orphan.orderId).toBe(ORPHAN_ORDER_ID);
  });

  it("puts the original value back on --revert", async () => {
    const run = runMigration("--revert");
    expect(run.status).toBe(0);
    const after = await caseRow(CONVERTIBLE_CASE_ID);
    expect(typeof after.orderId).toBe("string");
    expect(after.orderId).toBe(ORDER_ID);
  });
});

// The three shapes the first version got wrong, each one a way a data migration reports success
// while doing something else: a re-run that writes a second backup, a revert that overwrites a
// column somebody re-pointed, and a row whose own _id cannot be addressed at all.
describe("the migration's own bookkeeping", () => {
  const RERUN_CASE_ID = "0123456789abcdef0123456e";
  const REPOINTED_CASE_ID = "0123456789abcdef0123456f";
  const UNHEXED_CASE_ID = "not-a-hex-row-id";
  const OTHER_ORDER_ID = "0123456789abcdef01234577";

  const seed = async (caseId: string, orderId: string) => {
    await raw({
      insert: "order_cases",
      documents: [
        {
          _id: caseId === UNHEXED_CASE_ID ? caseId : { $oid: caseId },
          orderId,
          helpRequestId: { $oid: ORDER_ID },
          userId: { $oid: ORDER_ID },
          shopId: { $oid: ORDER_ID },
          status: "open",
          type: "other",
          openedAt: { $date: "2026-12-14T00:00:00.000Z" },
          updatedAt: { $date: "2026-12-14T00:00:00.000Z" },
        },
      ],
    });
  };

  const backupsFor = async (caseId: string) => {
    const answer: any = await raw({
      find: "objectid_migration_backups",
      filter: { rowId: { $oid: caseId } },
    });
    return answer?.cursor?.firstBatch ?? [];
  };

  beforeAll(async () => {
    await raw({
      delete: "order_cases",
      deletes: [
        {
          q: { _id: { $in: [{ $oid: RERUN_CASE_ID }, { $oid: REPOINTED_CASE_ID }, UNHEXED_CASE_ID] } },
          limit: 0,
        },
      ],
    });
    await raw({
      delete: "objectid_migration_backups",
      deletes: [
        { q: { rowId: { $in: [{ $oid: RERUN_CASE_ID }, { $oid: REPOINTED_CASE_ID }] } }, limit: 0 },
      ],
    });
    await insertOrder();
    await seed(RERUN_CASE_ID, ORDER_ID);
    await seed(REPOINTED_CASE_ID, ORDER_ID);
    await seed(UNHEXED_CASE_ID, ORDER_ID);
  });

  it("records one backup per row however many times --apply runs", async () => {
    runMigration("--apply");
    runMigration("--apply");
    expect((await backupsFor(RERUN_CASE_ID)).length).toBe(1);
  });

  it("skips a revert on a column that was re-pointed since, rather than overwriting it", async () => {
    runMigration("--apply");
    // Somebody re-points the case at another order, legitimately, between apply and revert.
    await raw({
      update: "order_cases",
      updates: [
        {
          q: { _id: { $oid: REPOINTED_CASE_ID } },
          u: { $set: { orderId: { $oid: OTHER_ORDER_ID } } },
          multi: false,
        },
      ],
    });
    const run = runMigration("--revert");
    expect(run.stdout).toContain(REPOINTED_CASE_ID);
    expect(run.stdout).toContain("skipped");
    const after = await caseRow(REPOINTED_CASE_ID);
    expect(after.orderId.$oid).toBe(OTHER_ORDER_ID);
  });

  it("lists a row whose own _id is not an ObjectId and does not touch it", async () => {
    const run = runMigration();
    expect(run.stdout).toContain(UNHEXED_CASE_ID);
    expect(run.stdout).toContain("cannot be addressed");
    const after: any = await raw({ find: "order_cases", filter: { _id: UNHEXED_CASE_ID }, limit: 1 });
    const row = after?.cursor?.firstBatch?.[0];
    expect(typeof row.orderId).toBe("string");
  });

  afterAll(async () => {
    await raw({
      delete: "order_cases",
      deletes: [
        {
          q: { _id: { $in: [{ $oid: RERUN_CASE_ID }, { $oid: REPOINTED_CASE_ID }, UNHEXED_CASE_ID] } },
          limit: 0,
        },
      ],
    });
    await raw({
      delete: "objectid_migration_backups",
      deletes: [
        { q: { rowId: { $in: [{ $oid: RERUN_CASE_ID }, { $oid: REPOINTED_CASE_ID }] } }, limit: 0 },
      ],
    });
  });
});

// The cycle. The spec had apply-apply and apply-repoint-revert and went green at two heads that
// could not undo themselves: the deterministic backup _id meant a second apply after a revert hit
// the existing record, was treated as already recorded, and never cleared the revertedAt the
// revert had stamped - so the second revert found nothing to do and the row stayed converted.
describe("apply, revert, apply, revert", () => {
  const CYCLE_CASE_ID = "0123456789abcdef01234578";
  const NO_USER_ORDER_ID = "0123456789abcdef01234579";

  const cleanup = async () => {
    await raw({ delete: "order_cases", deletes: [{ q: { _id: { $oid: CYCLE_CASE_ID } }, limit: 0 }] });
    await raw({
      delete: "orders",
      deletes: [{ q: { _id: { $in: [{ $oid: NO_USER_ORDER_ID }, { $oid: ORDER_ID }] } }, limit: 0 }],
    });
    await raw({
      delete: "objectid_migration_backups",
      deletes: [{ q: { rowId: { $oid: CYCLE_CASE_ID } }, limit: 0 }],
    });
  };

  beforeAll(async () => {
    await cleanup();
    await insertOrder();
    await raw({
      insert: "order_cases",
      documents: [
        {
          _id: { $oid: CYCLE_CASE_ID },
          orderId: ORDER_ID,
          helpRequestId: { $oid: CYCLE_CASE_ID },
          userId: { $oid: ORDER_ID },
          shopId: { $oid: ORDER_ID },
          status: "open",
          type: "other",
          openedAt: { $date: "2026-12-14T00:00:00.000Z" },
          updatedAt: { $date: "2026-12-14T00:00:00.000Z" },
        },
      ],
    });
    // An order with no userId at all: a missing column is not a string, and the count a person
    // reads before typing --apply has to say so.
    await raw({
      insert: "orders",
      documents: [{ _id: { $oid: NO_USER_ORDER_ID }, orderNumber: "ORD-NOUSER", isDeleted: false }],
    });
  });

  it("keeps the undo alive across a second cycle", async () => {
    runMigration("--apply");
    expect((await caseRow(CYCLE_CASE_ID)).orderId.$oid).toBe(ORDER_ID);

    const firstRevert = runMigration("--revert");
    expect(firstRevert.stdout).toContain(CYCLE_CASE_ID);
    expect((await caseRow(CYCLE_CASE_ID)).orderId).toBe(ORDER_ID);

    runMigration("--apply");
    expect((await caseRow(CYCLE_CASE_ID)).orderId.$oid).toBe(ORDER_ID);

    const secondRevert = runMigration("--revert");
    // The case the two refused heads could not pass: the second revert must find the work.
    expect(secondRevert.stdout).not.toContain("No applied conversions to revert");
    expect(secondRevert.stdout).toContain(CYCLE_CASE_ID);
    const after = await caseRow(CYCLE_CASE_ID);
    expect(typeof after.orderId).toBe("string");
    expect(after.orderId).toBe(ORDER_ID);
  });

  it("does not count a row with no value in the column as holding a string", async () => {
    const run = runMigration();
    // The order below has no userId at all. The report's claim is about strings, and a row with the
    // column absent is not one - `$exists` keeps it out of the offending set, so it is neither
    // listed nor counted. Naming it here would be the opposite of the fix: the point is that an
    // absent column is invisible to a report about strings, not that it gets a line of its own.
    expect(run.stdout).not.toContain("ORD-NOUSER");
    // And the count says one row, the case row that really does hold a string.
    expect(run.stdout).toMatch(/^1 row\(s\) hold a string/m);
  });

  afterAll(cleanup);
});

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
import { PrismaClient, type Prisma } from "@prisma/client";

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
let serverUrl: string | undefined;

// The database this describe is driving, and the client bound to it. Both are reassigned by each
// describe's beforeAll rather than shared: one database for the whole file is what made a case
// depend on the case before it - a row one describe needed was created by an earlier describe and
// deleted by its afterAll, so the later describes seeded rows pointing at nothing and passed for
// reasons unrelated to what they name.
let prisma: PrismaClient;
let databaseUrl: string;

const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

/** The replica set's URL with this database name on it. Only the name changes, so CI's own replica
 * set is reused and the isolation is still real: a row in one database is invisible to another. */
const databaseFor = (name: string) => {
  const url = new URL(String(serverUrl));
  url.pathname = `/${name}`;
  return url.toString();
};

const connect = (name: string) => {
  databaseUrl = databaseFor(name);
  // The shared guard ran before the first hook and saw the placeholder; each real URL is checked the
  // way it wants - a database whose name carries the marker - before anything is written.
  assertTestDatabase(databaseUrl, `objectid migration ${name}`);
  prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
};

/** Drop this describe's database and close its client. Nothing is left for the next describe to
 * inherit, and nothing is left on the server for the next run either. */
const disconnect = async () => {
  if (!prisma) return;
  await prisma.$runCommandRaw({ dropDatabase: 1 });
  await prisma.$disconnect();
};

const ORDER_ID = "0123456789abcdef0123456a";
const CONVERTIBLE_CASE_ID = "0123456789abcdef0123456b";
const ORPHAN_CASE_ID = "0123456789abcdef0123456c";
const ORPHAN_ORDER_ID = "0123456789abcdef0123456d";
// The pair of cases below use this id to prove the isolation rather than assume it: one describe
// writes it, the next asserts it is not there.
const LEAK_PROBE_CASE_ID = "0123456789abcdef0123457a";

const runMigration = (...args: string[]) =>
  spawnSync(process.execPath, ["scripts/migrate-string-objectids.mjs", ...args], {
    // The script is a separate process, so it is told which database this describe owns.
    env: { ...process.env, DATABASE_URL: databaseUrl },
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

beforeAll(async () => {
  // The environment wins when it names a server. CI's e2e flows job starts its own replica set and
  // exports MONGO_TEST_URL, and starting a second one on top of it is what that job failed on:
  // MongoMemoryReplSet never came up, the client sat in server selection for the full 120 seconds,
  // and five cases failed with a topology error that reads as a broken database rather than as a
  // harness that did not need to start a server. Locally there is nothing to reuse, so this starts
  // one. Either way it is one server for the file, and one database per describe.
  const provided = process.env.MONGO_TEST_URL ?? (process.env.DATABASE_URL !== PLACEHOLDER_URL ? process.env.DATABASE_URL : undefined);
  if (provided) {
    serverUrl = provided;
  } else {
    mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    serverUrl = mongod.getUri();
  }
}, 180000);

afterAll(async () => {
  await mongod?.stop();
});

describe("the string-ObjectId migration", () => {
  beforeAll(async () => {
    connect("bingo_test_migration_report");
    await clean();
    await insertOrder();
    await insertCase(CONVERTIBLE_CASE_ID, ORDER_ID);
    // A string pointing at an order that does not exist: the row this must not touch.
    await insertCase(ORPHAN_CASE_ID, ORPHAN_ORDER_ID);
  }, 180000);

  afterAll(async () => {
    await clean();
    await disconnect();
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
  const DATABASE = "bingo_test_migration_bookkeeping";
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
    connect(DATABASE);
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
    // A row under an entry that carries no owner must be reported, not crash: `ownerExists` builds
    // its skip sentence with `owner.slice(0, -1)`, so a null reaching it is a TypeError and the
    // run dies before printing anything. Asserting the sentence alone would pass on a run that
    // listed the row and then threw on the next one.
    expect(run.stderr).not.toContain("TypeError");
    expect(run.status).not.toBe(1);
    const after: any = await raw({ find: "order_cases", filter: { _id: UNHEXED_CASE_ID }, limit: 1 });
    const row = after?.cursor?.firstBatch?.[0];
    expect(typeof row.orderId).toBe("string");
  });

  it("reports a string orders._id the same way, under the other owner-less entry", async () => {
    // Both `_id` entries carry no owner, so both have to survive the same path. Only one of them
    // is seeded by the cases above, and the pair is what a tenth owner-less entry would look like.
    const unhexedOrderId = "not-an-objectid-order";
    await raw({
      insert: "orders",
      documents: [{ _id: unhexedOrderId, stateVersion: 0, orderNumber: "ORD-UNHEXED", isDeleted: false }],
    });
    const run = runMigration();
    expect(run.stdout).toContain(unhexedOrderId);
    expect(run.stdout).toContain("cannot be addressed");
    expect(run.stderr).not.toContain("TypeError");
    expect(run.status).not.toBe(1);
    const after: any = await raw({ find: "orders", filter: { _id: unhexedOrderId }, limit: 1 });
    const row = after?.cursor?.firstBatch?.[0];
    expect(row.orderNumber).toBe("ORD-UNHEXED");
  });

  it("writes a row that belongs to this describe's database only", async () => {
    await raw({
      insert: "order_cases",
      documents: [
        {
          _id: { $oid: LEAK_PROBE_CASE_ID },
          orderId: ORDER_ID,
          helpRequestId: { $oid: LEAK_PROBE_CASE_ID },
          userId: { $oid: ORDER_ID },
          shopId: { $oid: ORDER_ID },
          status: "open",
          type: "other",
          openedAt: { $date: "2026-12-14T00:00:00.000Z" },
          updatedAt: { $date: "2026-12-14T00:00:00.000Z" },
        },
      ],
    });
    expect(await caseRow(LEAK_PROBE_CASE_ID)).not.toBeNull();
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
    await disconnect();
  });
});

// The cycle. The spec had apply-apply and apply-repoint-revert and went green at two heads that
// could not undo themselves: the deterministic backup _id meant a second apply after a revert hit
// the existing record, was treated as already recorded, and never cleared the revertedAt the
// revert had stamped - so the second revert found nothing to do and the row stayed converted.
describe("apply, revert, apply, revert", () => {
  const DATABASE = "bingo_test_migration_cycle";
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
    connect(DATABASE);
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
      documents: [{ _id: { $oid: NO_USER_ORDER_ID }, stateVersion: 0, orderNumber: "ORD-NOUSER", isDeleted: false }],
    });
  });

  it("cannot see a row the previous describe wrote", async () => {
    // The pair with the case at the end of the bookkeeping describe: the same id, a different
    // database. If two describes shared one database this row would be here - and that is the
    // class of failure this file was fixed for twice, where a case fails because of what ran
    // before it rather than because of what it names.
    expect(await caseRow(LEAK_PROBE_CASE_ID)).toBeNull();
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

  afterAll(async () => {
    await cleanup();
    await disconnect();
  });
});

// The two columns an order is SEEN through.
//
// `orders.userId` and `orders.shopId` are `@db.ObjectId` too, and a string in either is invisible to
// every typed read: the buyer's own order list cannot see the order, and neither can the seller's.
// That is the half of this defect that fails quietly - nothing looks broken, a list is just short -
// so it is the half worth proving against the real client rather than against the report's count.
//
// The migration covers every column the guard reports, in one pass; these cases seed the two the
// marketplace reads through, and the typed read is the assertion: before the migration the order is
// not there, after it is, and after a revert it is not again. tests/unit/objectid-guard-and-repair-
// agree.spec.ts pins that "every column the guard reports" is the same nine for both scripts, so a
// widening on one side without the other reds there rather than showing up as a repair that reports
// rows it cannot fix.
describe("the columns an order is seen through", () => {
  const USER_ID = "0123456789abcdef0123458a";
  const SHOP_ID = "0123456789abcdef0123458b";
  const MISSING_USER_ID = "0123456789abcdef0123458c";
  const VISIBLE_ORDER_ID = "0123456789abcdef0123458d";
  const ORPHAN_ORDER_ID = "0123456789abcdef0123458e";
  // The orphan's shop is a real shop written the way the schema declares it, so the only string left
  // on that row is userId. A seller query on SHOP_ID therefore cannot pick the row up, and the case
  // is about the buyer's column rather than about two columns at once.
  const OTHER_SHOP_ID = "0123456789abcdef0123458f";

  const insertParty = (collection: string, id: string) =>
    raw({
      update: collection,
      updates: [
        { q: { _id: { $oid: id } }, u: { $set: { name: `scratch ${collection}`, isDeleted: false } }, upsert: true, multi: false },
      ],
    });

  // The shape under test: a column declared @db.ObjectId holding a plain string, which no writer in
  // this tree can produce - Prisma refuses a string there with P2023 - so it is seeded raw. The
  // values are passed as JSON so one row can carry a string in userId and an ObjectId in shopId.
  const insertOrderRow = (id: string, userId: Prisma.InputJsonValue, shopId: Prisma.InputJsonValue) =>
    raw({
      insert: "orders",
      documents: [
        {
          _id: { $oid: id },
          orderNumber: `ORD-SEEN-${id.slice(-2)}`,
          userId,
          shopId,
          status: "Paid",
          deliveryStatus: "Ordered",
          paymentMethod: "Credit Card",
          total: 250,
          isDeleted: false,
          stateVersion: 1,
          createdAt: { $date: "2026-12-14T00:00:00.000Z" },
          updatedAt: { $date: "2026-12-14T00:00:00.000Z" },
        },
      ],
    });

  const orderRow = async (id: string) => {
    const answer: any = await raw({ find: "orders", filter: { _id: { $oid: id } }, limit: 1 });
    return answer?.cursor?.firstBatch?.[0] ?? null;
  };

  beforeAll(async () => {
    connect("objectid_seen_through_test");
    await insertParty("users", USER_ID);
    await insertParty("shops", SHOP_ID);
    await insertParty("shops", OTHER_SHOP_ID);
    await insertOrderRow(VISIBLE_ORDER_ID, USER_ID, SHOP_ID);
    // The refusal case: a string pointing at a user that is not there. Turning it into a well-typed
    // reference to nothing would make it look correct, which is worse than an obviously wrong value.
    await insertOrderRow(ORPHAN_ORDER_ID, MISSING_USER_ID, { $oid: OTHER_SHOP_ID });
  }, 60000);

  it("is invisible to the buyer and the seller before the migration", async () => {
    expect(await prisma.orders.findMany({ where: { userId: USER_ID } })).toHaveLength(0);
    expect(await prisma.orders.findMany({ where: { shopId: SHOP_ID } })).toHaveLength(0);
  });

  it("makes the order visible to both of them after --apply, and records the originals", async () => {
    const run = runMigration("--apply");
    expect(run.status).toBe(0);

    const seenByBuyer = await prisma.orders.findMany({ where: { userId: USER_ID } });
    const seenBySeller = await prisma.orders.findMany({ where: { shopId: SHOP_ID } });
    expect(seenByBuyer.map((row) => row.id)).toEqual([VISIBLE_ORDER_ID]);
    expect(seenBySeller.map((row) => row.id)).toEqual([VISIBLE_ORDER_ID]);

    const row = await orderRow(VISIBLE_ORDER_ID);
    expect(row.userId).toEqual({ $oid: USER_ID });
    expect(row.shopId).toEqual({ $oid: SHOP_ID });

    const backups: any = await raw({
      find: "objectid_migration_backups",
      filter: { collection: "orders", column: "userId", rowId: { $oid: VISIBLE_ORDER_ID } },
      limit: 1,
    });
    // `originalValue`, which is the field the script writes and the one --revert reads. The case
    // asserted `original` and passed only because nothing compared the name.
    expect(backups?.cursor?.firstBatch?.[0]?.originalValue).toBe(USER_ID);
  });

  it("leaves the order whose buyer does not exist exactly as it was", async () => {
    const row = await orderRow(ORPHAN_ORDER_ID);
    expect(row.userId).toBe(MISSING_USER_ID);
    // And the guard's own report names it rather than converting it: the row is still a string, and
    // the line a person reads before typing --apply says why it was left alone.
    const run = runMigration();
    expect(run.stdout).toContain(`ORD-SEEN-${ORPHAN_ORDER_ID.slice(-2)}`);
    expect(run.stdout).toContain(`skip: no such user for ${MISSING_USER_ID}`);
  });

  it("puts both strings back on --revert, and the order goes back to being invisible", async () => {
    const run = runMigration("--revert");
    expect(run.status).toBe(0);

    const row = await orderRow(VISIBLE_ORDER_ID);
    expect(row.userId).toBe(USER_ID);
    expect(row.shopId).toBe(SHOP_ID);
    expect(await prisma.orders.findMany({ where: { userId: USER_ID } })).toHaveLength(0);
  });

  afterAll(async () => {
    // Not `disconnect()`: its `dropDatabase` never answered for this database after the cases had
    // converted and reverted rows (measured: the call printed its first line and never returned), and
    // the whole file then hung after every case in it had passed. The isolation these cases need is
    // the database name, and the replica set is destroyed with the run, so the client is closed and
    // the database is left to it.
    await prisma?.$disconnect();
  });
});

// A collection larger than one batch, read in order. The script pages on `_id` rather than with
// `getMore`, and this is the case that makes that provable: a skipped batch shows up as a missing id
// and a repeated one as a duplicate, where a cursor that cannot be continued shows up as nothing at
// all until somebody notices the count is wrong.
describe("paging past one batch", () => {
  const DATABASE = "bingo_test_migration_paging";
  const ORDER_ID = "0123456789abcdef01234600";
  // One more than the script's batch size, so the second page is a partial batch and the loop ends
  // on it rather than on a count.
  const ROWS = 1001;
  const ids = Array.from({ length: ROWS }, (_, i) =>
    (0x0123456789abcdef01234700n + BigInt(i)).toString(16).padStart(24, "0"),
  );

  beforeAll(async () => {
    connect(DATABASE);
    // Cleared before it is seeded, so a second run against a server that outlives the file starts
    // clean. The fixed `_id`s below are what the paging assertion compares against, and without this
    // delete the second run did not fail - it went green having seeded nothing, because a raw insert
    // of an `_id` that already exists comes back as a write error inside a successful reply rather
    // than raising, and the case then asserted against the rows the first run left behind. Measured
    // against one persistent server: the base left 1001 rows behind after a run and the next run
    // inserted none of them.
    await raw({
      delete: "order_cases",
      deletes: [{ q: { _id: { $in: ids.map((id) => ({ $oid: id })) } }, limit: 0 }],
    });
    await raw({
      update: "orders",
      updates: [
        {
          q: { _id: { $oid: ORDER_ID } },
          u: { $set: { orderNumber: "ORD-PAGED", isDeleted: false } },
          upsert: true,
          multi: false,
        },
      ],
    });
    await raw({
      insert: "order_cases",
      documents: ids.map((id) => ({
        _id: { $oid: id },
        // The shape under test: a plain string in a column declared @db.ObjectId.
        orderId: ORDER_ID,
        helpRequestId: { $oid: id },
        userId: { $oid: ORDER_ID },
        shopId: { $oid: ORDER_ID },
        status: "open",
        type: "other",
        openedAt: { $date: "2026-12-14T00:00:00.000Z" },
        updatedAt: { $date: "2026-12-14T00:00:00.000Z" },
      })),
    });
  }, 120000);

  it("reads every row once, in order, past the batch boundary", async () => {
    // The rows are there before the script is asked to read them: a short report has to be the
    // script's answer, not a seeding failure wearing the same shape.
    const seeded: any = await raw({ aggregate: "order_cases", pipeline: [{ $count: "n" }], cursor: {} });
    expect(seeded?.cursor?.firstBatch?.[0]?.n).toBe(ROWS);
    const run = runMigration();
    expect(run.status).toBe(0);
    const listed = [...run.stdout.matchAll(/order_cases\.orderId _id ([0-9a-f]{24})/g)].map((m) => m[1]);

    // Every row, once: a missing id is a skipped batch and a duplicate is a page read twice.
    expect(run.stdout).toContain(`${ROWS} row(s) hold a string`);
    expect(listed).toHaveLength(ROWS);
    expect(new Set(listed).size).toBe(ROWS);
    // And in `_id` order, which is the order the paging filter walks.
    expect(listed).toEqual(ids);
    expect(run.stdout).toContain(`${ROWS} row(s) hold a string; ${ROWS} can be converted`);
  });

  afterAll(async () => {
    // This describe drops its own database, which the one above cannot: that database had rows
    // converted and reverted, and `dropDatabase` never answered for it afterwards (measured). The
    // reason was inherited here by analogy and it does not hold - this case runs the report and
    // converts nothing, so the hang it cites cannot happen on this database. Leaving it behind is
    // what made a second run against a persistent server seed into its own leftovers.
    await disconnect();
  });
});


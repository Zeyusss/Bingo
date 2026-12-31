// What the ObjectId guard reports when a column declared `@db.ObjectId` holds something else.
//
// The guard exists because a string in one of those columns is invisible to every read that
// filters on it: the filter carries an ObjectId, MongoDB compares types as well as values, and
// the read answers cleanly while missing the row. This spec proves the guard sees that shape
// and that it says which collection, which column and which value - a guard that only exits
// non-zero tells a person there is a problem and not where it is.
//
// It runs the script as its own process against the same test database, the way a deploy runs
// it. The assertions are on the delta rather than on a pristine database: the baseline run's
// exit code is recorded first, and the malformed row has to change that answer and be named in
// the output. The integration suite shares one database, so a case that assumed it was empty
// would fail for a reason that has nothing to do with the guard. What that costs: on a database
// that already holds offenders the baseline is 1, so the well-formed case narrows to "does not
// name this id" - still true and still specific, just less than it looks on a clean one.
import { spawnSync } from "child_process";

// Required inside beforeAll, after DATABASE_URL is pointed at the test database. A module-level
// import binds the client at import time, and in CI DATABASE_URL is the application's database
// while MONGO_TEST_URL is the integration one - so the rows this spec writes would land in one
// database and the guard, handed the other, would answer clean.
let prisma: typeof import("@packages/libs/prisma").default;

// This file writes and deletes rows, so it proves it is pointed at a test database first.
const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

// A plain string in an ObjectId column is the shape the guard is for, and the value a person
// would have to recognise: it is printed, so it has to be a value this spec can look for.
const MALFORMED_ORDER_ID = "e2e-objectid-guard-plain-string";
const MALFORMED_USER_ID = "e2e-objectid-guard-plain-user";
const WELL_FORMED_ORDER_ID = "0123456789abcdef01234567";
const MALFORMED_CASE_ID = "0123456789abcdef01234570";
const WELL_FORMED_CASE_ID = "0123456789abcdef01234571";
// A row whose own `_id` is not an ObjectId, which is the one shape no update can repair: it is the
// residue arm's fixture, and the baseline is the file that decides whether such a row is accepted.
const UNADDRESSABLE_CASE_ID = "e2e-objectid-guard-unaddressable-id";
// The ledger's own fixture. Its two ObjectId columns were outside the guard's table until this case
// existed, which is why a plain-string row there was invisible to every typed ledger read and nothing
// red for it: readShopLedger, heldMinorForShop, discountMinorForShop and feeUnknownForShop all sum
// money over typed reads of this collection.
const MALFORMED_LEDGER_ORDER_ID = "e2e-objectid-guard-ledger-plain";
const WELL_FORMED_LEDGER_ENTRY_ID = "0123456789abcdef01234572";

// A ledger row, written through the raw command for the same reason the case rows are: the fixture has
// to be able to hold a value Prisma would refuse to write.
const insertLedgerEntry = (entryId: string, orderId: string | { $oid: string }) =>
  prisma.$runCommandRaw({
    insert: "ledger_entries",
    documents: [
      {
        _id: { $oid: entryId },
        orderId,
        shopId: { $oid: WELL_FORMED_ORDER_ID },
        account: "seller",
        entryType: "sale_earning",
        direction: "credit",
        amountMinor: 1000,
        currency: "EGP",
        availableAt: null,
        idempotencyKey: `e2e-objectid-guard:${entryId}`,
        createdAt: { $date: "2026-12-13T00:00:00.000Z" },
      },
    ],
  });

const removeLedgerEntries = () =>
  prisma.$runCommandRaw({
    delete: "ledger_entries",
    deletes: [
      {
        q: { _id: { $in: [{ $oid: WELL_FORMED_LEDGER_ENTRY_ID }] } },
        limit: 0,
      },
    ],
  });

const runGuard = () =>
  spawnSync(process.execPath, ["scripts/check-objectid-columns.mjs"], {
    // The same URL this file's own client was opened with, not whatever the shell carries.
    env: { ...process.env, DATABASE_URL: process.env.DATABASE_URL },
    encoding: "utf8",
  });

const insertCase = (
  id: string,
  orderId: string | { $oid: string },
  userId: string | { $oid: string } = { $oid: WELL_FORMED_ORDER_ID },
) =>
  prisma.$runCommandRaw({
    insert: "order_cases",
    documents: [
      {
        _id: { $oid: id },
        // The whole point of the fixture: one row written the way Prisma writes it, one the
        // way a hand insert does.
        orderId,
        helpRequestId: { $oid: id },
        userId,
        shopId: { $oid: WELL_FORMED_ORDER_ID },
        status: "open",
        type: "other",
        openedAt: { $date: "2026-12-13T00:00:00.000Z" },
        updatedAt: { $date: "2026-12-13T00:00:00.000Z" },
      },
    ],
  });

// A typed delete cannot reach the malformed row: it would coerce the id and miss, which is the
// same reason the read misses it. The delete goes through the raw command, on `_id`.
const removeCases = () =>
  prisma.$runCommandRaw({
    delete: "order_cases",
    deletes: [
      {
        q: { _id: { $in: [{ $oid: MALFORMED_CASE_ID }, { $oid: WELL_FORMED_CASE_ID }] } },
        limit: 0,
      },
    ],
  });

// An `_id` that is a plain string cannot be reached by a typed delete any more than by a typed
// read, so this row is written and removed through the raw command on `_id` alone.
const insertUnaddressableCase = () =>
  prisma.$runCommandRaw({
    insert: "order_cases",
    documents: [
      {
        _id: UNADDRESSABLE_CASE_ID,
        orderId: { $oid: WELL_FORMED_ORDER_ID },
        helpRequestId: { $oid: WELL_FORMED_ORDER_ID },
        userId: { $oid: WELL_FORMED_ORDER_ID },
        shopId: { $oid: WELL_FORMED_ORDER_ID },
        status: "open",
        type: "other",
        openedAt: { $date: "2026-12-13T00:00:00.000Z" },
        updatedAt: { $date: "2026-12-13T00:00:00.000Z" },
      },
    ],
  });

const removeUnaddressableCase = () =>
  prisma.$runCommandRaw({
    delete: "order_cases",
    deletes: [{ q: { _id: UNADDRESSABLE_CASE_ID }, limit: 0 }],
  });

// The guard's table membership is not asserted here any more. It moved to the unit suite when the
// table grew past the order and case references: `tests/unit/objectid-id-column-acceptance.spec.ts`
// compares the whole table to a named list and holds the header's own number against `--columns`,
// so a column leaving the table reds there, and `objectid-guard-and-repair-agree.spec.ts` holds the
// repair's exemption to its reasons. The copy of the list in this file was a third place for the
// same number, and it red on a widening that had been reviewed and approved - which is a case
// reporting that the table moved rather than that it broke.
//
// What is left here is what needs a database: the guard's answer to a row, by collection, column
// and value. A column this file drives has to be in the table for those cases to mean anything,
// which is why the two it inserts into are named in the assertions below.

describe("the ObjectId guard", () => {
  let baseline: number | null;

  beforeAll(async () => {
    const url = process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL;
    assertTestDatabase(url, "objectid guard test");
    process.env.DATABASE_URL = url;
    prisma = require("@packages/libs/prisma").default;
    await removeCases();
    baseline = runGuard().status;
  });

  afterAll(async () => {
    if (!prisma) return;
    await removeCases();
    await prisma.$disconnect();
  });

  it("does not name a row whose order id is an ObjectId", async () => {
    await insertCase(WELL_FORMED_CASE_ID, { $oid: WELL_FORMED_ORDER_ID });
    const run = runGuard();
    expect(run.status).toBe(baseline);
    expect(run.stderr).not.toContain(WELL_FORMED_ORDER_ID);
    await removeCases();
  });

  it("reds a row whose order id is a plain string, and names the column and the value", async () => {
    await insertCase(MALFORMED_CASE_ID, MALFORMED_ORDER_ID);
    const run = runGuard();
    // Exit 1 is the guard's answer to any offending row; the value in its output is this
    // row's, so the case cannot pass on somebody else's leftovers.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("order_cases.orderId");
    expect(run.stderr).toContain(MALFORMED_ORDER_ID);
    await removeCases();
    expect(runGuard().status).toBe(baseline);
  });

  it("answers 2, not 1, for an unaddressable row the baseline does not record", async () => {
    // The residue arm, and the reason the code is 2 rather than a finding: a reference column holding
    // a string is a row to repair, while a row whose own `_id` is a string and that the baseline does
    // not record means the file no longer describes this database. Folding the two into one count
    // made the exit code unable to say which had happened - the guard reported "rows to repair" for a
    // database it could not decide about.
    await removeUnaddressableCase();
    try {
      await insertUnaddressableCase();
      const run = runGuard();
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(UNADDRESSABLE_CASE_ID);
      expect(run.stderr).toContain("objectid-unaddressable.baseline.json");
    } finally {
      await removeUnaddressableCase();
    }
    // And the residue is gone once the row is: the code cannot be 2 for a database this case has
    // cleaned up, so the case cannot pass on a row it left behind. Whatever the reference columns
    // answer on this database - 0 or 1 - is not this case's business.
    expect(runGuard().status).not.toBe(2);
  });

  it("reds a case whose user id is a plain string, which the table did not look at before", async () => {
    // The five columns added on 20 Dec are the point of this case: the same row, the same insert,
    // and the only thing different is which column holds the string. Before the widening the guard
    // read this row as clean, because it never asked about `order_cases.userId`.
    await insertCase(WELL_FORMED_CASE_ID, { $oid: WELL_FORMED_ORDER_ID }, MALFORMED_USER_ID);
    const run = runGuard();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("order_cases.userId");
    expect(run.stderr).toContain(MALFORMED_USER_ID);
    await removeCases();
    expect(runGuard().status).toBe(baseline);
  });

  it("does not name a ledger row whose order id is an ObjectId", async () => {
    await insertLedgerEntry(WELL_FORMED_LEDGER_ENTRY_ID, { $oid: WELL_FORMED_ORDER_ID });
    const run = runGuard();
    expect(run.status).toBe(baseline);
    expect(run.stderr).not.toContain("ledger_entries.orderId");
    await removeLedgerEntries();
  });

  it("reds a ledger row whose order id is a plain string, which the table did not look at before", async () => {
    // The money table, and the reason it belongs here: every typed read of the ledger filters on these
    // columns, so a string row is a wallet figure summed over half its rows - and until this case there
    // was no instrument that would have said so.
    await insertLedgerEntry(WELL_FORMED_LEDGER_ENTRY_ID, MALFORMED_LEDGER_ORDER_ID);
    const run = runGuard();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("ledger_entries.orderId");
    expect(run.stderr).toContain(MALFORMED_LEDGER_ORDER_ID);
    await removeLedgerEntries();
    expect(runGuard().status).toBe(baseline);
  });
});

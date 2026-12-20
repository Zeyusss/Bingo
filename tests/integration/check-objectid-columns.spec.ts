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
import fs from "fs";
import path from "path";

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

// The guard walks a table, and nothing else pins the table's membership: an edit that renamed a
// column or dropped one would leave every other case green while the guard silently stopped
// looking at it. So the membership is asserted here, by name and by count - a tenth column
// appearing is a change somebody should have to notice, not a widening nobody reads.
//
// The four it started with were the columns the code's own sentence named. The five added on
// 20 Dec are the case's other references and the two collections' own `_id`, because a string in
// any of them is the same clean-but-wrong read one level down, and because the sentence that said
// "the only mixed column is orderId" rested on a table that never looked at them.
const GUARD_SOURCE = path.join(__dirname, "../../scripts/check-objectid-columns.mjs");

it("the guard's table names exactly the nine columns it covers", () => {
  // Resolved from this file's own directory, so it does not depend on the working directory jest
  // happens to run from - and if it is not there, the failure says so rather than reporting an
  // empty table, which would read like a broken guard instead of a moved file.
  if (!fs.existsSync(GUARD_SOURCE)) {
    throw new Error(
      `could not read the guard's source at ${GUARD_SOURCE}. This case resolves it from its own directory; a moved or renamed script is the likely cause.`,
    );
  }
  const source = fs.readFileSync(GUARD_SOURCE, "utf8");
  const pairs = Array.from(source.matchAll(/collection:\s*"([^"]+)",\s*column:\s*"([^"]+)"/g)).map(
    ([, collection, column]) => `${collection}.${column}`,
  );
  expect(pairs.sort()).toEqual([
    "order_cases._id",
    "order_cases.helpRequestId",
    "order_cases.orderId",
    "order_cases.shopId",
    "order_cases.userId",
    "order_events.orderId",
    "orders._id",
    "orders.shopId",
    "orders.userId",
  ]);
});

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
});

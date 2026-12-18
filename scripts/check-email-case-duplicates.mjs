// The pre-check for normalising email addresses on the read side.
//
//   node scripts/check-email-case-duplicates.mjs
//   node scripts/check-email-case-duplicates.mjs --self-check   # no database: exercises the three
//                                                              # findings against rows
//
// Why this runs before the read change rather than after it: every login lookup now normalises
// the address before it queries (packages/utils/email.ts), and every registration writes it
// normalised. Rows written before that are in whatever form the person typed, so a lowercased
// lookup does not find a row stored as "Zeyad@Example.com" - the read change locks that account
// out until the row is rewritten. This script answers the two questions that decide whether the
// read change is safe on a given database, and it writes nothing.
//
//   1. Rows whose stored address is not its own trimmed, lowercased form. Any of these is an
//      account the normalised lookup will stop finding, so the backfill is a prerequisite for
//      the read change rather than cleanup after it.
//   2. Addresses that differ only by case or surrounding space. Two rows that collapse to one
//      key cannot both keep it, and which one is the real account is a person's decision with
//      the rows in front of them - never this script's, and never a migration's.
//   3. Rows whose `emailNormalised` disagrees with their own `email`. The indexed lookup answers
//      on that field, so a row in that state is one where a login for address A resolves to the
//      row holding address B. The app cannot write it; a hand edit or a broken backfill can.
//
// Both comparisons run in JavaScript against the same helper the product calls, not in an
// aggregation. MongoDB's $toLower is ASCII-only: it leaves "Ünïcode@Example.com" as it found it,
// so a $expr comparison would report a row as unnormalised that the product considers clean, and
// - the one that matters - it would group "Ünï" and "ünï" as two keys when the product collapses
// them to one. The collision question is the dangerous one, and an ASCII-only answer to it is a
// false all-clear. So this reads every row that has a string address, in _id order, and decides
// each case in JS. That is more reading than an aggregation, and it is the only version whose
// answer means what the product means.
//
// Exit 0 means both counts are zero and the read change is safe as it stands. Exit 1 lists what
// it found, with the rows that carry it. Exit 2 means it could not run: no DATABASE_URL, or a
// collection it could not read - a pre-check that cannot see the data must not report clean.
//
// It reads the users and sellers collections, which is where a login looks an address up
// (admins are rows in `users` with role admin, so they are covered by the first). It does not
// look at emails stored anywhere else - an order's contact address, a newsletter row - because
// those are not identifiers anybody signs in with.
import { PrismaClient } from "@prisma/client";
import { normaliseEmail } from "./lib/create-admin.js";

const COLLECTIONS = ["users", "sellers"];

const SELF_CHECK = process.argv.slice(2).includes("--self-check");

if (!process.env.DATABASE_URL && !SELF_CHECK) {
  console.error(
    "No DATABASE_URL in this environment, so nothing was read. This check has to run where the database is: set DATABASE_URL to the stack you are about to deploy and run it again.",
  );
  process.exit(2);
}

const prisma = new PrismaClient();

// How many rows one find command returns. Paged by _id rather than with getMore, so a
// collection of any size is read without holding it in memory.
const BATCH = 500;
// Rows listed per finding. The counts are complete; the listing is a sample a person can look at.
const ROWS_LISTED = 25;
// Rows kept per colliding key, so a key with a thousand rows still prints a readable group.
const ROWS_PER_GROUP = 4;

// The id a person can paste into a query. A find over $runCommandRaw returns the raw BSON id,
// which is an object - String() on it prints "[object Object]" and the one thing this script
// exists to hand over is the id of the row to act on.
const idOf = (row) => {
  const raw = row?._id;
  if (raw && typeof raw === "object") {
    if (typeof raw.$oid === "string") return raw.$oid;
    if (typeof raw.toHexString === "function") return raw.toHexString();
  }
  return String(raw);
};

// `run` is the raw command runner, so `--self-check` can drive this function - projection, filter
// and all - against rows instead of a database. That matters: the projection is what hid the field
// the divergence check reads, and a self-check that skipped it would have passed on the broken file.
const page = async (collection, after, run = (command) => prisma.$runCommandRaw(command)) => {
  const filter = { email: { $type: "string" } };
  if (after !== null) filter._id = { $gt: after };
  const result = await run({
    find: collection,
    filter,
    projection: { email: 1, emailNormalised: 1, role: 1 },
    sort: { _id: 1 },
    limit: BATCH,
    batchSize: BATCH,
  });
  if (result?.ok !== 1) {
    throw new Error(`${collection}: ${JSON.stringify(result).slice(0, 300)}`);
  }
  return result?.cursor?.firstBatch ?? [];
};

const scan = async (collection, pager = page) => {
  const loose = [];
  let looseCount = 0;
  // Rows whose compared value does not match their own stored address. Nothing in the app can
  // write that state - every path writes both fields from one expression - but a hand-written
  // update or a backfill with a bug can, and the consequence is the worst one in this area: a
  // login for address A resolves to the row whose stored address is B, because the indexed
  // equality answers on the field. This script is the only place that reads every row and can
  // see the two disagree, so it reports it rather than leaving it to be discovered by a person
  // signing in to somebody else's account.
  const divergent = [];
  let divergentCount = 0;
  // normalised address -> how many rows carry it, and the first few of them.
  const groups = new Map();
  let after = null;
  for (;;) {
    const rows = await pager(collection, after);
    for (const row of rows) {
      const stored = row.email;
      // The product's own rule, not an approximation of it.
      const key = normaliseEmail(stored);
      if (stored !== key) {
        looseCount += 1;
        if (loose.length < ROWS_LISTED) {
          loose.push({ id: idOf(row), email: stored, role: row.role });
        }
      }
      const field = typeof row.emailNormalised === "string" ? row.emailNormalised : null;
      // The compared value: the field when the row carries one, and the stored address normalised
      // when it does not. Grouping on the STORED address was wrong - two rows stored under
      // different addresses that carry one compared value collide in the index and read as clean
      // here, which is the one sentence a deploy decision rests on.
      const compared = field ?? key;
      if (field !== null && field !== key) {
        divergentCount += 1;
        if (divergent.length < ROWS_LISTED) {
          divergent.push({ id: idOf(row), email: stored, field, role: row.role });
        }
      }
      const group = groups.get(compared) ?? { count: 0, rows: [] };
      group.count += 1;
      if (group.rows.length < ROWS_PER_GROUP) {
        group.rows.push({ id: idOf(row), email: stored, field, role: row.role });
      }
      groups.set(compared, group);
    }
    if (rows.length < BATCH) break;
    after = rows[rows.length - 1]._id;
  }
  const colliding = [...groups.entries()]
    .filter(([, group]) => group.count > 1)
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1));
  const collisions = colliding
    .slice(0, ROWS_LISTED)
    .map(([key, group]) => ({ key, ...group }));
  return {
    loose,
    looseCount,
    collisionCount: colliding.length,
    collisions,
    divergent,
    divergentCount,
  };
};

// What one collection's findings read as. Split out from the printing so `--self-check` can assert
// on the sentences and the ids without a database - the two things an operator acts on, and the
// two this script has got wrong before: a projection that hid the field the divergence check reads,
// an id printed as "[object Object]", and a collision counted on the stored address instead of the
// compared value the unique index enforces.
const describe = (collection, found) => {
  const { loose, looseCount, collisionCount, collisions, divergent, divergentCount } = found;
  const lines = [];
  lines.push(
    `${collection}: ${looseCount === 0 ? "no" : looseCount} row(s) whose stored address is not its own trimmed lowercase form; ${collisionCount === 0 ? "no" : collisionCount} address(es) that collide on the compared value; ${divergentCount === 0 ? "no" : divergentCount} row(s) whose compared value disagrees with their own address.`,
  );
  for (const row of loose) {
    lines.push(`  NOT-NORMALISED  ${collection}/${row.id}  ${JSON.stringify(row.email)}`);
  }
  if (looseCount > loose.length) {
    lines.push(`  ... and ${looseCount - loose.length} more not listed`);
  }
  for (const pair of collisions) {
    lines.push(`  COLLIDES  ${collection}  ${JSON.stringify(pair.key)}  x${pair.count}`);
    for (const row of pair.rows) {
      lines.push(
        `    ${collection}/${row.id}  address ${JSON.stringify(row.email)}  field ${JSON.stringify(row.field ?? null)}`,
      );
    }
  }
  for (const row of divergent) {
    lines.push(
      `  DIVERGES  ${collection}/${row.id}  address ${JSON.stringify(row.email)}  field ${JSON.stringify(row.field)}`,
    );
  }
  if (divergentCount > divergent.length) {
    lines.push(`  ... and ${divergentCount - divergent.length} more not listed`);
  }
  return { lines, problems: looseCount + collisionCount + divergentCount };
};

const main = async () => {
  let problems = 0;
  // A collection the scan could not read is not a finding, it is a hole in the answer: the rows it
  // holds may include the collision this run exists to catch. It is counted separately so the exit
  // code can say "not measured" rather than "measured, and here is what I found" - the two used to
  // share the code 1, which sent a reader to repair rows the run never saw.
  let unreadable = 0;
  for (const collection of COLLECTIONS) {
    let found;
    try {
      found = await scan(collection);
    } catch (error) {
      console.error(`${collection}: could not be read - ${String(error?.message ?? error)}`);
      unreadable += 1;
      continue;
    }
    const described = describe(collection, found);
    for (const line of described.lines) console.log(line);
    problems += described.problems;
  }

  if (unreadable > 0) {
    if (problems > 0) {
      console.log(
        `INCOMPLETE: ${problems} finding(s) in the collections that could be read, and ${unreadable} collection(s) that could not be. Repair the findings above, then run this again: the collections that could not be read may hold more.`,
      );
    } else {
      console.log(
        `INCOMPLETE: ${unreadable} collection(s) could not be read, so this run measured nothing about them.`,
      );
    }
    return 2;
  }
  if (problems === 0) {
    console.log(
      "ok: every stored address is already its own normalised form and no two collapse to one compared value, so the lookup finds every row.",
    );
    return 0;
  }
  console.log(
    `FAILED: ${problems} finding(s). A NOT-NORMALISED row is an account the lookup cannot find by its compared value, so the backfill is what fills it in. A COLLIDES group is a decision about which row is the real account, and it is not this script's to make. A DIVERGES row is one whose compared value names a different address than the row holds: a login for that address reaches this row, which nothing in the app can produce and only a hand-written write or a broken backfill would.`,
  );
  return 1;
};

// The branches this file exists for, driven with rows instead of a database. Each of the three has
// been wrong once, and a branch that cannot print the id it is reporting is not verified by
// reading it: the projection hid the field the divergence check reads, ids printed as
// "[object Object]", and collisions were counted on the stored address rather than on the value
// the unique index enforces.
const selfCheck = async () => {
  const rows = [
    // A raw BSON id, the way a find over $runCommandRaw returns one, and an address that is not
    // its own normalised form.
    { _id: { $oid: "5f0000000000000000000001" }, email: " Zeyad@Example.COM ", role: "user" },
    // The compared value names a different address than the row holds.
    {
      _id: { $oid: "5f0000000000000000000002" },
      email: "a@example.com",
      emailNormalised: "b@example.com",
      role: "user",
    },
    // The reviewer's measured shape: two rows with DIFFERENT stored addresses carrying one
    // compared value. The unique index refuses this pair, so the check has to report it - and it
    // is why the grouping key is the compared value and not the stored address.
    {
      _id: { $oid: "5f0000000000000000000003" },
      email: "dup1@example.com",
      emailNormalised: "dup@example.com",
      role: "seller",
    },
    {
      _id: { $oid: "5f0000000000000000000004" },
      email: "dup2@example.com",
      emailNormalised: "dup@example.com",
      role: "seller",
    },
  ];
  // A runner that behaves like the database for the two things this script relies on: the
  // projection decides which fields come back (`_id` always does), and the second page is empty.
  const fakeRunner = async (command) => {
    if (command.filter?._id) return { ok: 1, cursor: { firstBatch: [] } };
    const projected = rows.map((row) => ({
      _id: row._id,
      ...Object.fromEntries(
        Object.keys(command.projection ?? {})
          .filter((key) => key in row)
          .map((key) => [key, row[key]]),
      ),
    }));
    return { ok: 1, cursor: { firstBatch: projected } };
  };
  const fakePager = (collection, after) => page(collection, after, fakeRunner);
  const found = await scan("users", fakePager);
  const { lines, problems } = describe("users", found);
  const printed = lines.join("\n");

  const failures = [];
  const expect = (condition, what) => {
    if (!condition) failures.push(what);
  };
  expect(found.looseCount === 1, `NOT-NORMALISED: expected 1 row, got ${found.looseCount}`);
  expect(
    printed.includes("NOT-NORMALISED  users/5f0000000000000000000001"),
    "NOT-NORMALISED: the line does not carry the row id",
  );
  expect(found.divergentCount === 3, `DIVERGES: expected 3 rows, got ${found.divergentCount}`);
  expect(
    printed.includes(
      'DIVERGES  users/5f0000000000000000000002  address "a@example.com"  field "b@example.com"',
    ),
    "DIVERGES: the line does not carry the id and both values",
  );
  expect(
    found.collisionCount === 1,
    `COLLIDES: expected one group on the compared value, got ${found.collisionCount}`,
  );
  expect(
    found.collisions[0]?.key === "dup@example.com",
    `COLLIDES: expected the group keyed on the compared value, got ${JSON.stringify(found.collisions[0]?.key)}`,
  );
  expect(
    printed.includes('COLLIDES  users  "dup@example.com"  x2'),
    "COLLIDES: the group line does not name the compared value and its size",
  );
  expect(
    printed.includes("users/5f0000000000000000000003") &&
      printed.includes("users/5f0000000000000000000004"),
    "COLLIDES: the group does not name both row ids",
  );
  // A colliding key is one finding, not one per row: it is one decision for a person.
  // 1 not-normalised row + 1 colliding key + 3 divergent rows = 5.
  expect(problems === 5, `the finding count should be 5 (1 + 1 + 3), got ${problems}`);
  expect(!printed.includes("[object Object]"), "an id printed as [object Object]");

  if (failures.length) {
    for (const failure of failures) console.error(`SELF-CHECK FAILED ${failure}`);
    return 1;
  }
  console.log(
    "self-check ok: NOT-NORMALISED, DIVERGES and COLLIDES each report the id and the value a person acts on, and a pair the unique index would refuse is reported as a collision",
  );
  return 0;
};

(SELF_CHECK ? selfCheck() : main())
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    await prisma.$disconnect();
    console.error(`The check could not finish: ${String(error?.message ?? error)}`);
    process.exit(2);
  });

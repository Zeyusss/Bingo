// The pre-check for the unique index on ledger_entries (idempotencyKey).
//
// Every money movement in the tree writes its ledger row under a key that names the
// movement, and the unique index is what refuses the second write of it: the retry after a
// lost status update, the sync pass that runs while the first is still committing. The
// deploy creates the index with `npx prisma db push`, and a database that predates the line
// fails that push on a duplicate key - with the release half applied, because a failed index
// leaves the push where it stopped.
//
//   node scripts/check-ledger-idempotency-duplicates.mjs
//
// Exit 0 means the index will build. Exit 1 lists every key that is written more than once,
// with the rows that carry it. It reads only, and it takes its connection from DATABASE_URL
// like the other deploy checks.
//
// Two states block the build, and they are not the same state:
//
//   - One key written twice. Either one movement was recorded twice or two different
//     movements were given one key, and which of those it is decides whether the shop was
//     paid once or twice. That is a person's call with the payment in front of them.
//   - Two or more rows with no key at all, which is what a database written before the field
//     existed looks like. MongoDB indexes a missing field as null, so those rows collide with
//     each other rather than in pairs: the index cannot build until they are given keys or
//     removed, and no one of them is "the duplicate" to keep. Exactly one such row does not
//     collide with anything, so the index builds; it is reported as a warning, because a
//     second one would stop the build and the row is a movement recorded without its key.
//
// A Prisma filter cannot find the second state: the column is required in the schema, so a
// filter on it asks for a value, and a row that never had one does not match. Those rows are
// read through $runCommandRaw with $exists: false.
import { PrismaClient } from "@prisma/client";
import decision from "./lib/ledger-precheck-decision.js";

const prisma = new PrismaClient();
const ROWS_PER_KEY = 20;
const KEYS_LISTED = 20;

const showDate = (value) => {
  if (value && typeof value === "object" && "$date" in value) return String(value.$date);
  return value?.toISOString?.() ?? String(value ?? "-");
};
const showId = (value) => (value && typeof value === "object" && "$oid" in value ? value.$oid : String(value));
const showRef = (value) => {
  if (value === null || value === undefined) return "-";
  return typeof value === "object" && "$oid" in value ? value.$oid : String(value);
};
const line = (row) =>
  `${showId(row._id ?? row.id)}  ${row.entryType} ${row.direction} ${row.amountMinor}  account ${row.account}  order ${showRef(row.orderId)}  shop ${showRef(row.shopId)}  written ${showDate(row.createdAt)}`;

/**
 * Every key that carries more than one row, with its count.
 *
 * Grouped by the database through Prisma's own groupBy rather than a raw aggregation with a
 * cursor: the raw command answers a cursor id as a 64-bit value, and this process hands it
 * back as a JavaScript number, which loses the low digits and makes the second batch fail
 * with CursorNotFound. A count that silently stops at the first batch is worse than no count.
 */
const duplicatedKeys = async () => {
  const groups = await prisma.ledger_entries.groupBy({
    by: ["idempotencyKey"],
    _count: { _all: true },
    having: { idempotencyKey: { _count: { gt: 1 } } },
    orderBy: { idempotencyKey: "asc" },
  });
  return groups.map((group) => ({ key: String(group.idempotencyKey), rows: group._count._all }));
};

/** The rows behind one key, oldest first, with one extra so a truncated list can say so. */
const rowsForKey = async (key) =>
  prisma.ledger_entries.findMany({
    where: { idempotencyKey: key },
    select: {
      id: true,
      orderId: true,
      shopId: true,
      account: true,
      entryType: true,
      amountMinor: true,
      direction: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
    take: ROWS_PER_KEY + 1,
  });

/** The rows that never had a key, which a Prisma filter on a required column cannot match. */
const countWithoutKey = async () => {
  const answer = await prisma.$runCommandRaw({
    count: "ledger_entries",
    query: { $or: [{ idempotencyKey: { $exists: false } }, { idempotencyKey: null }] },
  });
  return Number(answer?.n ?? 0);
};

const rowsWithoutKey = async () => {
  const answer = await prisma.$runCommandRaw({
    find: "ledger_entries",
    filter: { $or: [{ idempotencyKey: { $exists: false } }, { idempotencyKey: null }] },
    projection: {
      account: 1,
      entryType: 1,
      amountMinor: 1,
      direction: 1,
      orderId: 1,
      shopId: 1,
      createdAt: 1,
    },
    sort: { createdAt: 1 },
    limit: ROWS_PER_KEY + 1,
    batchSize: ROWS_PER_KEY + 1,
  });
  return answer?.cursor?.firstBatch ?? [];
};

const main = async () => {
  const keyed = await duplicatedKeys();
  const unkeyedCount = await countWithoutKey();
  const unkeyed = unkeyedCount > 0 ? await rowsWithoutKey() : [];

  const verdict = decision.ledgerPrecheckVerdict({
    duplicatedKeys: keyed.length,
    unkeyedRows: unkeyedCount,
  });

  if (verdict === decision.CLEAN) {
    console.log("ledger_entries: no idempotency key is written twice and no row is missing one.");
    console.log("The unique index will build.");
    return 0;
  }

  if (verdict === decision.WARN) {
    console.warn(
      "1 row carries no idempotency key at all. MongoDB indexes a missing field as null, but one row cannot collide with itself, so the unique index will build. Give it a key anyway: it is a movement recorded before the field existed, and a second one would stop the build.",
    );
    for (const row of unkeyed.slice(0, ROWS_PER_KEY)) console.warn(`    ${line(row)}`);
    return 0;
  }

  if (unkeyedCount > 1) {
    console.error(
      `${unkeyedCount} rows carry no idempotency key at all. MongoDB indexes a missing field as null, so they collide with each other and the index cannot build until they are given keys or removed. These rows were written before the field existed.`,
    );
    for (const row of unkeyed.slice(0, ROWS_PER_KEY)) console.error(`    ${line(row)}`);
    if (unkeyedCount > ROWS_PER_KEY) {
      console.error(`    ... and ${unkeyedCount - ROWS_PER_KEY} more with no key`);
    }
  }

  if (keyed.length > 0) {
    const keysWord = keyed.length === 1 ? "key is" : "keys are";
    console.error(
      `${keyed.length} idempotency ${keysWord} written more than once. Each one is money: read the rows and decide which is the movement before the push.`,
    );
    for (const group of keyed.slice(0, KEYS_LISTED)) {
      // The finding is the key and its count, which are already in hand; the rows are the detail. A
      // read that fails here used to throw out of the finding path and exit 2, whose message says
      // nothing was measured over a run that measured this - so the key is printed either way and the
      // failure is said beside it.
      let rows;
      try {
        rows = await rowsForKey(group.key);
      } catch (error) {
        const reason = String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error);
        console.error(`  key ${group.key}  ${group.rows} rows - the rows could not be listed (${reason.slice(0, 200)})`);
        console.error(`    read them by hand with this filter: idempotencyKey, then the amount and the account on each row`);
        continue;
      }
      console.error(`  key ${group.key}  ${group.rows} rows`);
      for (const row of rows.slice(0, ROWS_PER_KEY)) console.error(`    ${line(row)}`);
      if (group.rows > ROWS_PER_KEY) {
        console.error(`    ... and ${group.rows - ROWS_PER_KEY} more rows under this key`);
      }
    }
    if (keyed.length > KEYS_LISTED) {
      console.error(
        `  ... and ${keyed.length - KEYS_LISTED} more keys, not listed. The count above is every key in the collection, not a batch: fix these and run the check again to see the rest.`,
      );
    }
  }

  return 1;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    // 2, not 1: 1 is the finding arm - these keys are duplicated - and a run that could not
    // read the collection has found nothing. A reader told 1 goes looking for money rows that
    // were never seen.
    console.error(`the check could not read the database: ${String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error)}`);
    console.error("This is not a clean answer and not a list of keys: nothing was measured.");
    await prisma.$disconnect();
    process.exit(2);
  });

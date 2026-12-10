// Which statuses are actually on withdrawal_requests, and is any of them one nobody classified?
//
// `withdrawal_requests.status` is a String with a default, not an enum, so the six statuses in
// WITHDRAWAL_STATUSES are closed by convention and not by the database. A seventh value - written
// by a migration, a manual fix, or another service against the same collection - is invisible to
// every set in play: COUNTED_TOWARD_CAPS, OPEN_CAP_STATUSES and SETTLED_CAP_STATUSES all name the
// statuses they include, so a row with a value they do not name counts as zero. The four caps reads
// are declared exemptions to row 1207 for exactly that reason (see
// scripts/check-withdrawal-freeze-read.js), and this script answers the question no code change can:
// does such a row exist, and which one is it.
//
// It reads and prints. Nothing is written, nothing is repaired: which status a row should carry is a
// decision about money that moved, and a script that guessed it would be the defect one level up.
//
//   node scripts/check-withdrawal-status-values.mjs
//
// Exit 0: every row's status is one of the six, or the collection is empty. Exit 1: at least one
// row carries a value outside the list, and the rows are printed; or the script could not read the
// list it is checking against, which is a failure rather than a clean run.
import { PrismaClient } from "@prisma/client";
import withdrawalStatuses from "./lib/withdrawal-statuses.js";

const { knownStatuses } = withdrawalStatuses;
const SAMPLE_ROWS = 5;

const asId = (value) => {
  if (value === null || value === undefined) return "(none)";
  if (typeof value === "string") return value;
  if (typeof value.toHexString === "function") return value.toHexString();
  if (typeof value.$oid === "string") return value.$oid;
  return String(value);
};

const main = async (prisma) => {
  const known = knownStatuses();
  const reply = await prisma.$runCommandRaw({
    aggregate: "withdrawal_requests",
    pipeline: [
      {
        $group: {
          _id: "$status",
          rows: { $sum: 1 },
          amountMinor: { $sum: "$amountMinor" },
        },
      },
      { $sort: { rows: -1 } },
    ],
    cursor: {},
  });
  const groups = reply?.cursor?.firstBatch ?? [];
  const total = groups.reduce((sum, group) => sum + Number(group.rows ?? 0), 0);

  console.log(
    `withdrawal statuses: ${groups.length} distinct value(s) over ${total} row(s); ${known.length} known: ${known.join(", ")}`,
  );
  for (const group of groups) {
    const status = group._id === null || group._id === undefined ? "(no status field)" : String(group._id);
    const unknown = !known.includes(status);
    console.log(
      `  ${unknown ? "UNKNOWN " : "known   "} ${status.padEnd(22)} rows=${group.rows}  amountMinor=${group.amountMinor ?? 0}`,
    );
  }
  if (total === 0) {
    console.log("\nNo withdrawal_requests rows were read, so no status was checked: this proves nothing either way.");
    return 0;
  }

  const unknownGroups = groups.filter((group) => {
    const status = group._id === null || group._id === undefined ? "" : String(group._id);
    return !known.includes(status);
  });
  if (unknownGroups.length === 0) {
    console.log("\nEvery row carries one of the six statuses.");
    return 0;
  }

  for (const group of unknownGroups) {
    const status = group._id === null || group._id === undefined ? null : String(group._id);
    const rows = await prisma.withdrawal_requests.findMany({
      where: { status },
      select: { id: true, shopId: true, status: true, amountMinor: true, requestedAt: true },
      take: SAMPLE_ROWS,
    });
    console.log(`\n${group.rows} row(s) with status ${status === null ? "(none)" : status}:`);
    for (const row of rows) {
      console.log(
        `  ${asId(row.id)}  shop=${asId(row.shopId)}  amountMinor=${row.amountMinor ?? "-"}` +
          `  requestedAt=${row.requestedAt ? new Date(row.requestedAt).toISOString() : "-"}`,
      );
    }
    if (Number(group.rows) > rows.length) console.log(`  ... and ${Number(group.rows) - rows.length} more`);
  }
  console.log(
    "\nA status outside the six counts as zero toward every cap and balance set in play: the shop reads" +
      "\nas holding more than it does, the recipient reads as having taken less than they did, and the" +
      "\ncommit read lets a write through. Decide what each row's status should be by what the rail" +
      "\nactually did with the money, then write it - this script will not guess, and row 1207 is where" +
      "\nthe reads learn to refuse a value they cannot classify.",
  );
  return 1;
};

const prisma = new PrismaClient();
main(prisma)
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error?.message ?? error);
    await prisma.$disconnect();
    process.exit(1);
  });

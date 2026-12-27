// One open case per order: the partial unique index Prisma cannot declare.
//
// order_cases.orderId is indexed but not unique, and helpRequestId is unique per
// request, not per order. A buyer who creates a second help request and opens a
// case inside the read-to-commit window of the first gets two open cases on one
// order: the older one is invisible to the buyer, still live in the admin queue
// and the auto-decision sweep, and the refund keys are per case so they do not
// dedupe each other.
//
// The filter is the two open statuses, so a decided or closed case leaves the
// index and a legitimate reopen returns to "open" and is covered again. Prisma
// cannot express a partial index, so this runs by hand as a deploy step:
//
//   node scripts/check-open-cases-per-order.mjs   # must exit 0 first
//   node scripts/create-open-case-index.mjs
//
// Creating it twice is safe: an identical index is reported as existing.
//
// A build is refused while an order already holds two open cases, and a refused build leaves the
// deploy half applied - so this script now collapses the duplicates first rather than telling the
// operator to run another command. The collapse keeps one case per order and closes the rest
// through the order service's own writer (scripts/lib/open-case-duplicate-close.js, re-exported
// beside decideCase): the row stays, it records `closeReason: "duplicate"`, and a case_events row
// names the case that was kept. Nothing is deleted, so a duplicate the buyer opened themselves
// keeps its page.
//
// The canonical rule, in the script's own words so the next reader does not have to infer it:
//   - a case that holds money wins whatever its age;
//   - with none moneyed, the earliest openedAt wins (ObjectId as the last tie-break);
//   - with more than one moneyed, this script does not choose - it refuses and lists the order
//     and its cases, because two cases holding money on one order is a person's decision.
// "Holds money" reads two places on purpose: the ORDER's refundOwedMinor above zero, or any
// case's fundsFrozenAt set. There is no case-level refundOwedMinor.
import { PrismaClient } from "@prisma/client";
import { decideExistingIndex, OPEN_CASE_INDEX } from "./lib/index-definition.js";
import { closeDuplicatesOnOrder, OPEN_STATUSES } from "./lib/open-case-duplicate-close.js";

const COLLECTION = "order_cases";
const INDEX_NAME = OPEN_CASE_INDEX.name;
const prisma = new PrismaClient();

// What is actually on the collection, read rather than inferred from a reply.
// Creating an index that exists answers ok:1 with no error, so a second run used
// to print "Created" again: idempotent in effect, a lie in the deploy log.
const listIndexes = async () => {
  try {
    const result = await prisma.$runCommandRaw({ listIndexes: "order_cases" });
    return result?.cursor?.firstBatch ?? [];
  } catch (error) {
    // A collection that has never been written has no indexes to list.
    if (String(error?.message ?? error).includes("ns does not exist")) return [];
    throw error;
  }
};

// Every order that holds more than one open case, collapsed one order at a time. A group the rule
// cannot choose refuses the whole run before anything is written: the index would not build over
// it either, and a half-collapsed store is harder to read than an untouched one.
const collapseDuplicates = async () => {
  const rows = await prisma.order_cases.findMany({
    where: { status: { in: OPEN_STATUSES } },
    select: { id: true, orderId: true, status: true, openedAt: true, fundsFrozenAt: true },
    orderBy: { openedAt: "asc" },
  });
  const byOrder = new Map();
  for (const row of rows) {
    const list = byOrder.get(String(row.orderId)) ?? [];
    list.push(row);
    byOrder.set(String(row.orderId), list);
  }
  const groups = [...byOrder.entries()].filter(([, list]) => list.length > 1);
  if (groups.length === 0) return { ok: true, orders: 0, closed: 0 };

  const refused = [];
  let closed = 0;
  for (const [orderId] of groups) {
    const result = await closeDuplicatesOnOrder(prisma, orderId);
    if (!result.ok) {
      refused.push({ orderId, moneyed: result.moneyed });
      continue;
    }
    closed += result.closed.filter((one) => one.ok && !one.alreadyClosed).length;
  }

  if (refused.length > 0) {
    console.error(
      `Refused: ${refused.length} order(s) hold more than one open case and more than one of them holds money, so this script will not choose which case carries the question.`,
    );
    for (const one of refused) {
      console.error(`  order ${one.orderId}: moneyed cases ${one.moneyed.join(", ")}`);
    }
    console.error("A person decides which case is kept on each of those orders, then this runs again.");
    return { ok: false, orders: groups.length, closed };
  }
  return { ok: true, orders: groups.length, closed };
};

const main = async () => {
  // The shape is declared once, in scripts/lib/index-definition.js, because the boot check reads
  // the same one: a check comparing against its own copy is how an index of the right name with
  // the wrong filter passes as the guard.
  const wanted = OPEN_CASE_INDEX;
  const present = (await listIndexes()).find((index) => String(index?.name ?? "") === INDEX_NAME);
  // The name is not the guard. An index of this name with another predicate is the case this
  // script used to report as done, and the collection was left without the constraint. The
  // decision and the exit that goes with it come from the library, so a case can drive all three
  // outcomes without a database; this function only prints and exits what it is told.
  const decision = decideExistingIndex(present, wanted, COLLECTION);
  if (decision.action === "refuse") {
    console.error(decision.message);
    return decision.code;
  }
  if (decision.action === "done") {
    console.log(decision.message);
    return decision.code;
  }

  // Collapse before create: a build refused over duplicates mid-deploy leaves the release half
  // applied, and the command the boot refusal names has to be the command that works.
  const collapse = await collapseDuplicates();
  if (!collapse.ok) return 1;
  if (collapse.closed > 0) {
    console.log(
      `Closed ${collapse.closed} duplicate open case(s) across ${collapse.orders} order(s); the case that was kept on each is named in its case_events row.`,
    );
  }

  try {
    await prisma.$runCommandRaw({
      createIndexes: "order_cases",
      indexes: [
        wanted,
      ],
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    if (message.includes("E11000") || message.toLowerCase().includes("duplicate")) {
      console.error("Refused: an order already holds more than one open case.");
      console.error("Run node scripts/check-open-cases-per-order.mjs, close all but one case on each order it lists, then run this again.");
      return 1;
    }
    throw error;
  }

  // The reply said ok; the collection says whether it is there.
  if (!(await listIndexes()).some((index) => String(index?.name ?? "") === INDEX_NAME)) {
    console.error(`${INDEX_NAME} is not on order_cases after the create. Check the server log before deploying.`);
    return 1;
  }
  console.log(`Created ${INDEX_NAME}: one order can hold one open case.`);
  return 0;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(error?.message ?? error);
    await prisma.$disconnect();
    process.exit(1);
  });

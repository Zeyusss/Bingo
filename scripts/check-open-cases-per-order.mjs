// The pre-check for the partial unique index on order_cases (scripts/create-open-case-index.mjs).
//
// The index allows one case per order in an open status. MongoDB refuses to build
// it while duplicates exist, and a refused build leaves the deploy half applied,
// so this runs first and prints every order that would block it.
//
//   node scripts/check-open-cases-per-order.mjs
//
// Exit 0 means the index will build. Exit 1 lists the orders with more than one
// open case; a person decides which case is the real one and closes the other
// before the index is created. Exit 2 means the check could not read the database
// at all, which is not a clean answer and not a list of orders: a run that measured
// nothing must not report that an index will build. It reads only.
import { PrismaClient } from "@prisma/client";

const OPEN = ["open", "awaiting_seller"];
const prisma = new PrismaClient();

const main = async (client = prisma) => {
  const cases = await client.order_cases.findMany({
    where: { status: { in: OPEN } },
    select: { id: true, orderId: true, helpRequestId: true, status: true, openedAt: true },
    orderBy: { openedAt: "asc" },
  });

  const byOrder = new Map();
  for (const row of cases) {
    const list = byOrder.get(row.orderId) ?? [];
    list.push(row);
    byOrder.set(row.orderId, list);
  }
  const blocking = [...byOrder.entries()].filter(([, list]) => list.length > 1);

  if (blocking.length === 0) {
    const casesWord = cases.length === 1 ? "open case" : "open cases";
    const ordersWord = byOrder.size === 1 ? "order" : "orders";
    console.log(`${cases.length} ${casesWord} across ${byOrder.size} ${ordersWord}: no order holds more than one.`);
    console.log("The partial unique index will build.");
    return 0;
  }

  const blockingWord = blocking.length === 1 ? "order holds" : "orders hold";
  console.error(`${blocking.length} ${blockingWord} more than one open case. Close all but one before creating the index:`);
  for (const [orderId, list] of blocking) {
    console.error(`  order ${orderId}`);
    for (const row of list) {
      console.error(`    case ${row.id}  status ${row.status}  opened ${row.openedAt?.toISOString?.() ?? row.openedAt}  help request ${row.helpRequestId}`);
    }
  }
  return 1;
};

const run = async (client = prisma) => {
  try {
    return await main(client);
  } catch (error) {
    console.error(`the check could not read the database: ${String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error)}`);
    console.error("This is not a clean answer and not a list of orders: nothing was measured.");
    return 2;
  }
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    console.error(`the check could not read the database: ${String(error?.message ?? error).split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? String(error)}`);
    console.error("This is not a clean answer and not a list of orders: nothing was measured.");
    await prisma.$disconnect();
    process.exit(2);
  });

#!/usr/bin/env -S npx ts-node
// Does every order's log still say what its columns say? Read-only, on demand.
//
// The check itself lives in apps/order-service/src/utils/order-events-replay.ts,
// because the nightly job and this script must not be two implementations of one
// rule: the job (jobs/order-events-replay.schedule.ts) records what it finds where
// a person sees it, and this prints it for whoever is asking about a row.
//
// Usage (DATABASE_URL is read by the Prisma client, as every other script here
// does). The flags are not decoration: without them the documented command does not run, two ways.
// `npx ts-node scripts/order-events-replay.ts` exits 1 on TS2591/TS2584, because the root
// `tsconfig.json` carries `files: []` and its ts-node block sets only `rootDir`, so nothing pulls in
// the node types. With `TS_NODE_TRANSPILE_ONLY=1` alone it exits 1 on
// `Cannot find module '@packages/utils/order-state'`, because the path aliases live in
// `tsconfig.base.json` and nothing registers `tsconfig-paths` for ts-node. `env -u DATABASE_URL` is
// there because an empty or unset value is what this script must not inherit: it exits 2 with the
// Prisma client's own initialization error rather than pretending it read the database.
//
//   env -u DATABASE_URL TS_NODE_TRANSPILE_ONLY=1 npx ts-node -r tsconfig-paths/register scripts/order-events-replay.ts                # every order, oldest first
//   ... scripts/order-events-replay.ts --limit 5000     # a bounded first pass
//   ... scripts/order-events-replay.ts --order <id>     # one order, with its log
//   ... scripts/order-events-replay.ts --json           # the findings as JSON
//
// The full command, spelled out for each form:
//
//   env -u DATABASE_URL TS_NODE_TRANSPILE_ONLY=1 npx ts-node -r tsconfig-paths/register \
//     scripts/order-events-replay.ts [--limit N | --order <id> | --json]
//
// Exit 0 means the columns agree with the logs, 1 means at least one order does
// not and every disagreement is listed, 2 means the database could not be read,
// and 3 means the page held rows and none of them could be compared, which is not
// the same answer as an empty table and must not read as one to a shell.
// A non-zero answer is information: nothing in the deploy branches on it. The
// thing that pages someone is the nightly job's recorded run, not this.
import { PrismaClient } from "@prisma/client";
import { findProjectionDrift } from "../apps/order-service/src/utils/order-events-replay";

// The arguments and the client are handed in, so the branch below can be driven by a case. Built
// at import time, this file read process.argv and opened a client the moment anything imported it,
// which is why the message an operator reads had no case for as long as it was wrong.
export type ReplayDeps = { prisma: Parameters<typeof findProjectionDrift>[0] };

export const main = async (argv: string[], deps: ReplayDeps): Promise<number> => {
  const argOf = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const asJson = argv.includes("--json");

  const limit = Number(argOf("limit") ?? 0) || undefined;
  const orderId = argOf("order");

  let replay;
  try {
    replay = await findProjectionDrift(deps.prisma, { limit, orderId });
  } catch (error) {
    console.error(`Could not replay the order logs: ${error}`);
    return 2;
  }

  const { orders, compared, findings, excludedFixtures, excludedOver } = replay;
  // A count over a bounded read is a fact about the first N rows, so the sentence names the window
  // when that is what it has. Without this the line says "N orders not compared" about a page.
  const excludedNote =
    excludedFixtures > 0
      ? ` (${excludedFixtures}${excludedOver === "page" ? ` of the first ${orders + excludedFixtures} read` : ""} order(s) not compared: their session id is not a bare UUID)`
      : "";

  if (orders === 0) {
    // A page that held rows and compared none of them is not an empty table, and saying so is
    // the whole difference between an operator checking the data and an operator believing the
    // instrument: with a small --limit, one fixture row in the page reaches this branch.
    if (excludedFixtures > 0 && !orderId) {
      console.log(
        `Nothing to compare: the page held ${excludedFixtures} order(s) and none of them had a bare-UUID session id, so none was compared.`,
      );
      // 3, not 0: an operator reading this by hand is told, and a script calling it can tell this
      // apart from a page where every order agreed.
      return 3;
    }
    console.log(orderId ? `No order ${orderId}.` : "No orders to replay.");
    return 0;
  }

  if (asJson) {
    console.log(JSON.stringify(replay, null, 2));
  } else if (findings.length === 0) {
    console.log(
      `Every order agrees with its log: ${compared} of ${orders} compared` +
        (compared < orders ? ` (${orders - compared} carry no events)` : "") +
        excludedNote +
        ".",
    );
  } else {
    console.log(
      `${findings.length} finding(s) across ${orders} order(s)` +
        excludedNote +
        ":\n",
    );
    for (const finding of findings) {
      const event = finding.lastEvent
        ? ` [last event seq ${finding.lastEvent.seq} ${finding.lastEvent.kind} ${finding.lastEvent.at ?? "no time"} by ${finding.lastEvent.actorType ?? "unknown"}]`
        : "";
      console.log(`  ${finding.orderId}  ${finding.kind}: ${finding.detail}${event}`);
    }
    console.log(
      "\nNothing was changed. Each row above is a column a screen and a money path read. A `status` or `deliveryStatus` row is the log disagreeing with it; a `log-silent` row is a column no event in that order's log has ever named, which is a write that recorded nothing rather than a fold that answered wrongly.",
    );
  }

  return findings.length === 0 ? 0 : 1;
};

if (require.main === module) {
  const prisma = new PrismaClient();
  main(process.argv.slice(2), { prisma })
    .then(async (code) => {
      await prisma.$disconnect();
      process.exit(code);
    })
    .catch(async (error) => {
      console.error(error);
      await prisma.$disconnect();
      process.exit(2);
    });
}

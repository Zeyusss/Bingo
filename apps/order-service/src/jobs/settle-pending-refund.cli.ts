// Runs the refund reconcile's per-order step, settlePendingRefund, on the orders
// whose ids are given, with the same provider functions the scheduled job uses.
// It exists so an end-to-end flow can drive the real refund checks against a
// provider stub without loading the cron job. It writes: it is a test entry, not
// an operator tool, and refuses to run on an order that is not a cancelled order
// with a pending refund.
//
//   npx esbuild apps/order-service/src/jobs/settle-pending-refund.cli.ts \
//     --bundle --platform=node --format=cjs --target=node20 \
//     --external:@prisma/client \
//     --outfile=node_modules/.cache/settle-pending-refund.cjs
//   DATABASE_URL='mongodb://...' node node_modules/.cache/settle-pending-refund.cjs <orderId>...
//
// Prints one JSON line per order: {"id":"...","state":"..."}.
import { PrismaClient } from '@prisma/client';
import { PENDING_REFUND_SELECT, refundableFrom, settlePendingRefund } from '../utils/settle-pending-refund';
import { processRefund, refundAlreadyIssued, refundAtProvider } from '../utils/processRefund';
import { assertPrismaClientMatchesSchema } from '@packages/libs/prisma/client-schema-stamp';



type CliDeps = Parameters<typeof settlePendingRefund>[1] & {
  prisma: {
    orders: { findFirst: (args: any) => Promise<any> };
    $disconnect: () => Promise<void>;
  };
};

/**
 * One JSON line per id, and the ids after a throw are still attempted.
 *
 * The catch is per id because the output is: a driver reading this stream cannot tell a run that
 * stopped from a run that finished, and every id after the first throw would silently never be
 * attempted. So a failed id prints its own line, the loop goes on, and the count comes back for the
 * exit code.
 *
 * It does not retry, and it is not meant to. The retry lives in `settlePendingRefund`, whose arms
 * return `{ state: "pending" }` themselves; this catch decides only whether the next id runs.
 */
export const runIds = async (ids: string[], deps: CliDeps): Promise<{ failures: number }> => {
  const { prisma } = deps;
  let failures = 0;
  for (const id of ids) {
    try {
      const order = await prisma.orders.findFirst({
        // The same two origins the sweep selects, so an operator pointing at an owed-and-unread row
        // - a cap and no status - gets it settled rather than `not-pending`. The per-order step below
        // takes both, so a narrower read here would be the only door that could not reach the row.
        where: { id, status: 'Cancelled', AND: [refundableFrom('pending')] },
        // The same projection the cron job uses, so the two feeders cannot drift:
        // a field missing here reads as undefined and prices the row as though
        // nothing had gone back.
        select: { ...PENDING_REFUND_SELECT },
      });
      if (!order) {
        console.log(JSON.stringify({ id, state: 'not-pending' }));
        continue;
      }
      const { state } = await settlePendingRefund(order as any, deps);
      console.log(JSON.stringify({ id, state }));
    } catch (orderError) {
      // The id's own line, in the same shape as a settled one, so a driver that reads the stream
      // sees every id it asked about. The message is the error's own, which is where the write is
      // named when a write is what failed, and the exit code still reports that the batch failed.
      failures += 1;
      const said = orderError instanceof Error ? orderError.message : String(orderError);
      console.log(JSON.stringify({ id, state: 'failed', error: said }));
    }
  }
  return { failures };
};

export const main = async () => {
  // Coverage is a call, not an import. Every service's main.ts asks this before it builds a client;
  // this entrypoint builds its own, so without the same line a scheduled repair runs on a client
  // older than the schema and fails the first write that names a new field - naming the field, not
  // the cause. First statement in main(), before the client exists.
  assertPrismaClientMatchesSchema();
  const ids = process.argv.slice(2);
  if (ids.length === 0) {
    console.error('Give at least one order id.');
    process.exit(1);
  }
  const prisma = new PrismaClient();
  try {
    const { failures } = await runIds(ids, {
      prisma: prisma as any,
      refundAlreadyIssued,
      refundStateAtProvider: refundAtProvider,
      processRefund,
      logger: {
        info: (message) => console.error(message),
        warning: (message) => console.error(message),
        error: (message) => console.error(message),
      },
    });
    if (failures > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
};

// Only when run, not when imported: the spec drives `runIds` with its own prisma and provider
// stubs, and an unguarded `main()` would read this process's argv and end the test run.
if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

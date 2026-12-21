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

const ids = process.argv.slice(2);

const main = async () => {
  if (ids.length === 0) {
    console.error('Give at least one order id.');
    process.exit(1);
  }
  const prisma = new PrismaClient();
  try {
    for (const id of ids) {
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
      const { state } = await settlePendingRefund(order as any, {
        prisma,
        refundAlreadyIssued,
        refundStateAtProvider: refundAtProvider,
        processRefund,
        logger: {
          info: (message) => console.error(message),
          warning: (message) => console.error(message),
          error: (message) => console.error(message),
        },
      });
      console.log(JSON.stringify({ id, state }));
    }
  } finally {
    await prisma.$disconnect();
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

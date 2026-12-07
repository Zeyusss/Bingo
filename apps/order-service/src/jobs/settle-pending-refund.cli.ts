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
import { settlePendingRefund } from '../utils/settle-pending-refund';
import { processRefund, refundAlreadyIssued, refundStateAtProvider } from '../utils/processRefund';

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
        where: { id, refundStatus: 'pending', status: 'Cancelled' },
        select: {
          id: true,
          userId: true,
          paymentMethod: true,
          paymentIntentId: true,
          total: true,
          updatedAt: true,
          refundAttempts: true,
          refundLastAttemptAt: true,
          refundedMinor: true,
          refundNote: true,
          refundOwedMinor: true,
        },
      });
      if (!order) {
        console.log(JSON.stringify({ id, state: 'not-pending' }));
        continue;
      }
      const { state } = await settlePendingRefund(order as any, {
        prisma,
        refundAlreadyIssued,
        refundStateAtProvider,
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

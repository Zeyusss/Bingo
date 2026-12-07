// Entry for tests/e2e/jobs.mjs: runs one reconcile job the way the hourly cron
// runs it - the real job function, the real client, the real database - and
// prints the result plus whatever the alert path would have told the admin.
// Bundled by the flow, never run on its own.
//
// Two things this entry has to do that the coupon-claim entry does not, both of
// which cost an afternoon if you meet them cold (see tests/e2e/README.md):
//
//  - Bundle with --format=esm --packages=external. The cjs recipe fails here:
//    kafkajs is inlined and its dynamic require("events") throws under esm, and
//    cjs crashes on import.meta.url in the graph.
//  - Exit explicitly. Importing order-lifecycle.job.ts schedules the cron jobs
//    at module body, so the process stays alive after the job has finished, and
//    a hung entry is a CI timeout instead of a red test.
import { PrismaClient } from '@prisma/client';
import {
  checkCardDelivery,
  runCouponUsageReconcile,
  runReservedStockReconcile,
} from '../../apps/order-service/src/jobs/order-lifecycle.job';

const [kind] = process.argv.slice(2);

const logger = {
  info: () => {},
  debug: () => {},
  warning: (message: string) => console.error(`warning: ${message}`),
  error: (message: string) => console.error(`error: ${message}`),
};

(async () => {
  const prisma: any = new PrismaClient();
  try {
    // No alert argument: the job's own fallback runs, which is the path the move
    // exists for and the one the checks read back as a notification row.
    const result =
      kind === 'stock'
        ? await runReservedStockReconcile({ prisma, logger })
        : kind === 'card'
          ? await checkCardDelivery()
          : await runCouponUsageReconcile({ prisma, logger });
    // Written synchronously and awaited: process.exit() does not wait for a
    // piped stdout to drain, and the flow reads this line.
    await new Promise<void>((resolve) => {
      process.stdout.write(`${JSON.stringify({ result })}\n`, () => resolve());
    });
    await prisma.$disconnect();
  } catch (error) {
    // Without this the exit below would turn a throw into a silent success,
    // which is the exact failure mode these checks exist to catch.
    console.error(error);
    await prisma.$disconnect().catch(() => {});
    process.exit(1);
  }
  // The job module scheduled the crons on import; nothing else ends this process.
  process.exit(0);
})();

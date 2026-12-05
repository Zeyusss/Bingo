// Operator entry for the coupon usage reconcile: the same code the scheduled job
// runs, on demand, so the state can be looked at without waiting for the window.
// Dry run unless --apply is given, so looking never writes anything.
//
//   npx ts-node --transpile-only \
//     --compiler-options '{"module":"commonjs","target":"es2022","esModuleInterop":true}' \
//     apps/order-service/src/jobs/coupon-usage-reconcile.cli.ts
//   ... --apply   # writes the corrected counters
//
// It is for looking and for a deliberate repair, not a routine step: the job in
// order-lifecycle.job.ts runs every 6 hours on its own.
import { PrismaClient } from '@prisma/client';
import { reconcileCouponUsage } from '../utils/coupon-usage-reconcile';

const apply = process.argv.includes('--apply');

const main = async () => {
  const prisma = new PrismaClient();
  try {
    const result = await reconcileCouponUsage({
      prisma,
      apply,
      logger: {
        info: (message) => console.log(message),
        warning: (message) => console.warn(message),
        error: (message) => console.error(message),
      },
    });
    console.log(apply ? 'Applied.' : 'Dry run. Pass --apply to write.');
    console.log(JSON.stringify(result));
  } finally {
    await prisma.$disconnect();
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

// Operator entry for the coupon usage reconcile: the same code the scheduled job
// runs, on demand, so the state can be looked at without waiting for the window.
// Dry run unless --apply is given, so looking never writes anything.
//
//   npx esbuild apps/order-service/src/jobs/coupon-usage-reconcile.cli.ts \
//     --bundle --platform=node --format=cjs --target=node20 \
//     --external:@prisma/client \
//     --outfile=node_modules/.cache/coupon-usage-reconcile.cjs
//   DATABASE_URL='mongodb://...' node node_modules/.cache/coupon-usage-reconcile.cjs
//   ... --apply   # writes the corrected counters
//   ... --apply --max-fixes 200   # raise the per-run ceiling for a backlog
//
// The repair path needs the database to be a replica set: Prisma wraps updateMany
// in a transaction, so a standalone mongod fails every --apply with P2031, while
// the report path works either way.
//
// Bundled rather than run through ts-node: TypeScript 6 in this repo rejects the
// module/compiler-options override ts-node needs (TS5011/TS5110).
//
// It is for looking and for a deliberate repair, not a routine step: the job in
// order-lifecycle.job.ts runs hourly on its own.
import { PrismaClient } from '@prisma/client';
import { reconcileCouponUsage } from '../utils/coupon-usage-reconcile';
import { assertPrismaClientMatchesSchema } from '@packages/libs/prisma/client-schema-stamp';



const apply = process.argv.includes('--apply');

// The per-run ceiling. The job keeps the default of 50; the override is here for
// a backlog that a single run cannot clear.
const maxFixes = (() => {
  const index = process.argv.findIndex((arg) => arg === '--max-fixes' || arg.startsWith('--max-fixes='));
  if (index === -1) return undefined;
  const arg = process.argv[index];
  const raw = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : process.argv[index + 1];
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.error(`--max-fixes needs a positive number, got ${raw ?? 'nothing'}.`);
    process.exit(1);
  }
  return Math.floor(parsed);
})();

const main = async () => {
  // Coverage is a call, not an import. Every service's main.ts asks this before it builds a client;
  // this entrypoint builds its own, so without the same line a scheduled repair runs on a client
  // older than the schema and fails the first write that names a new field - naming the field, not
  // the cause. First statement in main(), before the client exists.
  assertPrismaClientMatchesSchema();
  const prisma = new PrismaClient();
  try {
    const result = await reconcileCouponUsage({
      prisma,
      apply,
      ...(maxFixes === undefined ? {} : { maxFixes }),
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

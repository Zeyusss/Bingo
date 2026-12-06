// Operator entry for the reserved stock reconcile: the same code the scheduled
// job runs, on demand, so the counters can be looked at without waiting for the
// window. Dry run unless --apply is given, so looking never writes anything.
//
//   npx esbuild apps/order-service/src/jobs/stock-reconcile.cli.ts \
//     --bundle --platform=node --format=cjs --target=node20 \
//     --external:@prisma/client \
//     --outfile=node_modules/.cache/stock-reconcile.cjs
//   DATABASE_URL='mongodb://...' node node_modules/.cache/stock-reconcile.cjs
//   ... --apply   # raises the counters that are short of their held rows
//   ... --apply --max-fixes 200   # raise the per-run ceiling for a backlog
//
// Bundled rather than run through ts-node: TypeScript 6 in this repo rejects the
// module/compiler-options override ts-node needs (TS5011/TS5110).
//
// It is for looking and for a deliberate repair, not a routine step: the job in
// order-lifecycle.job.ts runs hourly on its own.
import { PrismaClient } from '@prisma/client';
import { reconcileReservedStock } from '../utils/stock-reconcile';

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
  const prisma = new PrismaClient();
  try {
    const result = await reconcileReservedStock({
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

// Keeps products.reservedStock in step with the held reservation rows.
import type { PrismaClient } from "@prisma/client";
import { rawCursorBatch } from "./raw-cursor";
import type { Prisma } from "@prisma/client";
//
// The counter and the rows can drift, and the drift is invisible until it bites:
// a product's reservedStock can end up short of the units its held rows say are
// held. Every commit or release that then looks for those units in the counter
// finds fewer than the row claims, and commitReservation answers by taking the
// line from available stock instead - the sale completes, the row is marked
// committed, and the counter stays short for the next one. Nothing ever counted
// the two against each other, so the shortfall only ever grew.
//
// What this recounts, and what it refuses to touch:
// - Held rows are the record of what is reserved. For each product the counter
//   should be at least their sum.
// - When the counter is SHORT of its held rows, this adds the difference. It
//   never touches available stock: those units were taken from stock when they
//   were reserved and the counter simply lost them, so putting them back in
//   reservedStock is what lets the release or the commit find them again. It
//   cannot oversell, because it takes nothing out of stock.
// - When the counter is ABOVE its held rows it is reported and never written.
//   A checkout session from before the reservation table existed holds units in
//   the counter with no row at all, so an excess is the expected shape of that
//   legacy path, not proof of a defect. Lowering it would either strand units
//   with nothing to release them or, if stock were raised with it, put another
//   buyer's hold back on sale.
// - The stored value is read first and every write is conditional on the value
//   that was read, so a reserve or release that lands in between makes the write
//   miss and the next run counts it. Nothing is overwritten with a count taken
//   before the change.
// - A run rewrites at most `maxFixes` products and says so; a backlog is worked
//   off a slice at a time rather than refused, which is what left the drift in
//   place on every run of the coupon counter before that job took a slice.
// - An absent counter (a product written before the default existed) cannot be
//   matched by a conditional write, so those are counted apart and named with
//   the script that repairs them.

export type StockReconcileLogger = {
  info: (message: string) => void;
  warning: (message: string) => void;
  error: (message: string) => void;
};

export type StockReconcileResult = {
  checked: number;
  /** Products whose counter is short of their held rows. */
  differing: number;
  /** Products this run actually wrote. Always 0 in a dry run. */
  fixed: number;
  /** Products a dry run would write. */
  wouldFix: number;
  /** Products whose reservedStock is absent, so this job cannot write them. */
  unwritable: number;
  /** Products whose counter is above their held rows. Reported, never written. */
  excessProducts: number;
  /** Units those products hold beyond their rows. */
  excessUnits: number;
  /**
   * The first few products behind `excessProducts`, so the surplus has an
   * identity an operator can look at. Capped at `MAX_EXCESS_SAMPLES`: two
   * integers in a job's details are not something anyone can act on, and an
   * uncapped list is not something a log should carry.
   */
  excessSamples: Array<{ id: string; title: string; stored: number; held: number }>;
  /**
   * Rows whose commit took the units from available stock because the
   * reservation's counter was already short. They are the phantom units behind
   * `excessUnits`, counted here so the marker is looked at rather than only
   * durable. Counted, never repaired: the marker says which side a drift came
   * from, not which way the counter should move.
   */
  lostReservations: number;
  lostUnits: number;
  /** The same count for the last day, so a run shows what is new. */
  lostReservationsLastDay: number;
  /** Held rows pointing at a product that no longer exists. Reported, never written. */
  danglingRows: number;
  danglingUnits: number;
  /** Set when a run had more to do than its ceiling, so the rest waits. */
  stopped?: string;
};

// A run that would rewrite more products than this stops at the ceiling and
// leaves the rest for the next run. The number is a slice, not a judgement:
// a backlog that size is worked off, not refused.
export const MAX_STOCK_FIXES_PER_RUN = 50;

// How many of the products holding a surplus are named in a run. The count and
// the units are always exact; this is how many of them get a line.
export const MAX_EXCESS_SAMPLES = 10;

// More held units than this for one product is not believable here. Reported and
// left alone rather than written into the counter.
export const MAX_PLAUSIBLE_HELD_UNITS = 100000;

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

// Prisma cannot filter on an absent required field, so this is how the counters
// are asked whether they are there at all. One find for the whole set, not one
// per product: on a mass zeroing - the drift this job exists for - a per-product
// round trip would make an hourly run issue one raw call per product forever and
// fix none of them. A failed lookup answers an empty set, and the caller reports
// the ordinary miss: a product whose counter reads 0 and is really 0 is not a
// problem to chase.
/**
 * The `_id` of a raw `find` row, whichever shape Mongo answered with.
 *
 * The rows are `Prisma.JsonValue`, so `row?._id` was a property read on a union that under the
 * `any` this function used to take was never checked. A row that is not an object has no id; a
 * `$oid` is read as the string it carries; anything else is stringified the way the row arrived.
 */
const rawRowId = (row: Prisma.JsonValue): string | null => {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return null;
  const value = (row as Prisma.JsonObject)._id;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const oid = (value as Prisma.JsonObject).$oid;
    if (typeof oid === 'string') return oid;
  }
  if (value === null || value === undefined) return null;
  return String(value);
};

const absentCounters = async (prisma: PrismaClient, productIds: string[]): Promise<Set<string>> => {
  if (productIds.length === 0) return new Set();
  try {
    const res = await prisma.$runCommandRaw({
      find: 'products',
      filter: { _id: { $in: productIds.map((id) => ({ $oid: id })) }, reservedStock: null },
      projection: { _id: 1 },
      // The first batch is the whole answer, and it is read without draining the
      // cursor. Mongo's default is 101 documents, so above that the ids past the
      // batch would be counted as present: they would then fall into the fixable
      // slice, miss their conditional write, and log a race that never happened.
      // Asking for one batch the size of the set makes the single read exact.
      batchSize: productIds.length,
    });
    const batch = rawCursorBatch(res);
    const absent = new Set<string>();
    for (const row of batch) {
      const id = rawRowId(row);
      if (id) absent.add(id);
    }
    return absent;
  } catch {
    return new Set();
  }
};

const summaryLine = (result: StockReconcileResult, applied: boolean): string =>
  `Reserved stock reconcile: checked ${plural(result.checked, 'product', 'products')}, ` +
  `${result.differing} short of their held rows, ` +
  `${applied ? `${result.fixed} fixed` : `${result.wouldFix} would be fixed`}, ` +
  `${result.unwritable > 0 ? `${result.unwritable} cannot be written (no reservedStock; run scripts/backfill-product-counters.mjs), ` : ''}` +
  `${plural(result.excessProducts, 'product holds', 'products hold')} more than their rows (${plural(result.excessUnits, 'unit', 'units')}, left alone: a pre-table session holds units with no row), ` +
  `counter conversions lost: ${result.lostReservations} (${plural(result.lostUnits, 'unit', 'units')}, ${result.lostReservationsLastDay} in the last day, taken from available stock: the row names the order and product), ` +
  `${plural(result.danglingRows, 'held row points', 'held rows point')} at a product that is gone (${plural(result.danglingUnits, 'unit', 'units')})` +
  `${result.stopped ? `, stopped: ${result.stopped}` : ''}.`;

type Differing = {
  id: string;
  title: string;
  stored: number;
  held: number;
};

/**
 * Recount every product's held reservation rows and raise the counters that are
 * short of them. With `apply: false` it reports and writes nothing. Running it
 * twice in a row changes nothing the second time.
 */
export const reconcileReservedStock = async ({
  prisma,
  logger,
  apply,
  maxFixes = MAX_STOCK_FIXES_PER_RUN,
}: {
  prisma: PrismaClient;
  logger: StockReconcileLogger;
  apply: boolean;
  /** Overrides the per-run ceiling. The scheduled job leaves it at the default. */
  maxFixes?: number;
}): Promise<StockReconcileResult> => {
  // The stored values first: these are what the writes below are conditioned on.
  const products = await prisma.products.findMany({
    select: { id: true, title: true, reservedStock: true },
  });

  // One grouped sum for the whole table. `groupBy` returns productId as the same
  // string the product rows carry, and Prisma pages the result itself, so a
  // product past the first batch is still counted. A raw aggregate hands back
  // ObjectIds and a cursor, and reading only its first batch would count the
  // rest as zero rows and then write that zero.
  const grouped = await prisma.stock_reservations.groupBy({
    by: ['productId'],
    where: { state: 'held' },
    _sum: { quantity: true },
  });
  const heldByProduct = new Map<string, number>();
  const unreadable: unknown[] = [];
  for (const group of grouped ?? []) {
    const productId = group?.productId;
    if (typeof productId !== 'string') {
      // A key this code cannot read used to be skipped, which reads as "this
      // product holds nothing" - and every counter below is then computed from a
      // map missing rows the job never saw. Abort: a reconcile that cannot read
      // the rows must neither report nor fix.
      unreadable.push(productId);
      continue;
    }
    heldByProduct.set(productId, Number(group._sum?.quantity ?? 0));
  }
  if (unreadable.length > 0) {
    const stopped =
      `${unreadable.length} grouped rows carry a productId this code cannot read ` +
      `(first: ${JSON.stringify(unreadable[0])}); refusing to reconcile rather than ` +
      `count them as no held rows`;
    logger.error(`Reserved stock reconcile: ${stopped}.`);
    return {
      checked: products.length,
      differing: 0,
      fixed: 0,
      wouldFix: 0,
      unwritable: 0,
      excessProducts: 0,
      excessUnits: 0,
      excessSamples: [],
      lostReservations: 0,
      lostUnits: 0,
      lostReservationsLastDay: 0,
      danglingRows: 0,
      danglingUnits: 0,
      stopped,
    };
  }
  const known = new Set(products.map((product: any) => product.id));

  // Held rows whose product is gone: report them, count them into nothing,
  // delete nothing. The purge already owns deleting those rows.
  const danglingIds = [...heldByProduct.keys()].filter((productId) => !known.has(productId));
  const danglingRows = danglingIds.length;
  const danglingUnits = danglingIds.reduce(
    (sum, productId) => sum + (heldByProduct.get(productId) ?? 0),
    0,
  );
  for (const productId of danglingIds) {
    logger.warning(
      `Reserved stock reconcile: ${plural(heldByProduct.get(productId) ?? 0, 'held unit points', 'held units point')} at product ${productId}, which no longer exists. Left alone.`,
    );
  }

  // The rows whose commit had to take its units from available stock: the
  // phantom units behind the excess, in the same report so the surplus has an
  // explanation beside it. Counted, not repaired.
  const lostSince = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [lost, lostRecent] = await Promise.all([
    prisma.stock_reservations.aggregate({
      where: { reservationLostAt: { not: null } },
      _count: { _all: true },
      _sum: { quantity: true },
    }),
    prisma.stock_reservations.count({
      where: { reservationLostAt: { gte: lostSince } },
    }),
  ]);

  const differing: Differing[] = [];
  const excessSamples: StockReconcileResult['excessSamples'] = [];
  let excessProducts = 0;
  let excessUnits = 0;
  const result: StockReconcileResult = {
    checked: products.length,
    differing: 0,
    fixed: 0,
    wouldFix: 0,
    unwritable: 0,
    excessProducts: 0,
    excessUnits: 0,
    excessSamples,
    lostReservations: Number(lost?._count?._all ?? 0),
    lostUnits: Number(lost?._sum?.quantity ?? 0),
    lostReservationsLastDay: Number(lostRecent ?? 0),
    danglingRows,
    danglingUnits,
  };

  for (const product of products) {
    const held = heldByProduct.get(product.id) ?? 0;
    const stored = typeof product.reservedStock === 'number' ? product.reservedStock : 0;
    if (held > MAX_PLAUSIBLE_HELD_UNITS) {
      logger.error(
        `Reserved stock reconcile: product ${product.id} (${product.title}) has ${held} held units, which is not believable. Left at ${stored}.`,
      );
      continue;
    }
    if (held > stored) {
      differing.push({ id: product.id, title: product.title, stored, held });
    } else if (stored > held) {
      // Expected on the legacy path, so this is a count and a line, not a fix.
      excessProducts += 1;
      excessUnits += stored - held;
      if (excessSamples.length < MAX_EXCESS_SAMPLES) {
        excessSamples.push({ id: product.id, title: product.title, stored, held });
        logger.warning(
          `Reserved stock reconcile: product ${product.id} (${product.title}) stores reservedStock ${stored}, held rows say ${held}: ${stored - held} unit(s) beyond its rows. Left alone: an excess is expected on the legacy path, and this job does not lower a counter.`,
        );
      }
    }
  }
  result.differing = differing.length;
  result.excessProducts = excessProducts;
  result.excessUnits = excessUnits;

  // An absent counter reads as 0 and can never be matched by a conditional
  // write, so those are kept out of the slice: spending the ceiling on products
  // this job cannot fix would leave the fixable ones waiting behind a backlog
  // that never shrinks.
  //
  // Every differing product is examined, not only the ones that fit in the
  // slice, because `unwritable` is a number an operator acts on: counting only
  // the ones reached before the slice filled would report a fraction of the
  // products that need the backfill script on any run with a backlog. One find
  // answers for the whole set, so the count is exact and the run costs one round
  // trip however large the backlog is.
  const absent = await absentCounters(
    prisma,
    differing.filter((item) => item.stored === 0).map((item) => item.id),
  );
  const fixable: Differing[] = [];
  for (const item of differing) {
    if (item.stored === 0 && absent.has(item.id)) {
      result.unwritable += 1;
      logger.error(
        `Reserved stock reconcile: product ${item.id} (${item.title}) has no reservedStock on its row, so the ${item.held} held units could not be written. Run scripts/backfill-product-counters.mjs.`,
      );
      continue;
    }
    // The ceiling is checked before the push: a run allowed zero fixes must
    // write none, and a product past the ceiling is left for the next run
    // rather than added to a slice that has no room for it.
    if (fixable.length >= maxFixes) continue;
    fixable.push(item);
  }

  if (differing.length > fixable.length) {
    result.stopped =
      differing.length > maxFixes
        ? `${differing.length} products are short of their held rows, more than the ${maxFixes} a run may rewrite; this run rewrites the first ${fixable.length} it can and the rest wait for the next`
        : `${differing.length} products are short, ${fixable.length} of them fixable here; the rest cannot be written by this job`;
    logger.warning(`Reserved stock reconcile: ${result.stopped}.`);
  }

  if (!apply) {
    for (const item of fixable) {
      result.wouldFix += 1;
      logger.info(
        `Reserved stock reconcile (dry run): product ${item.id} (${item.title}) stores ${item.stored}, held rows say ${item.held} (+${item.held - item.stored}).`,
      );
    }
    logger.info(summaryLine(result, false));
    return result;
  }

  for (const item of fixable) {
    // Conditional on what was read: a reserve or a release that landed while
    // this ran changes the counter, this misses, and the next run counts it.
    const written = await prisma.products.updateMany({
      where: { id: item.id, reservedStock: item.stored },
      data: { reservedStock: { increment: item.held - item.stored } },
    });
    if (Number(written?.count ?? 0) === 1) {
      result.fixed += 1;
      logger.warning(
        `Reserved stock reconcile: product ${item.id} (${item.title}) stored reservedStock ${item.stored}, held rows said ${item.held}. Raised by ${item.held - item.stored}.`,
      );
    } else if (item.stored === 0 && (await absentCounters(prisma, [item.id])).has(item.id)) {
      logger.error(
        `Reserved stock reconcile: product ${item.id} (${item.title}) lost its reservedStock while the run was working; left for the next run.`,
      );
    } else {
      logger.warning(
        `Reserved stock reconcile: product ${item.id} (${item.title}) changed while the run was working; left for the next run.`,
      );
    }
  }

  logger.info(summaryLine(result, true));
  return result;
};

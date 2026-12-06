import prisma from '@packages/libs/prisma';

// Cart lines whose product is deleted or gone are removed on writes, not on
// reads: a GET must not change state. Called from add, update and remove - the
// paths that already write - and once a week for everyone else by
// sweepOrphanedCartLines, which the cart cleanup job calls.
//
// The product lookup deliberately asks only for id and isDeleted and decides in
// code. products.isDeleted is optional, and a Prisma predicate on it cannot
// match a row where it was never written, so `{ isDeleted: false }` would read a
// live product as dead and delete a buyer's line.
const deleteDeadLines = async (lines: { id: string; productId: string }[]): Promise<number> => {
  if (lines.length === 0) return 0;
  const productIds = [...new Set(lines.map((line) => line.productId))];
  const products = await prisma.products.findMany({
    where: { id: { in: productIds } },
    select: { id: true, isDeleted: true },
  });
  const alive = new Set(
    products.filter((product: any) => product.isDeleted !== true).map((product: any) => product.id),
  );
  const deadIds = lines.filter((line) => !alive.has(line.productId)).map((line) => line.id);
  if (deadIds.length === 0) return 0;
  const { count } = await prisma.cart_items.deleteMany({ where: { id: { in: deadIds } } });
  return count;
};

/** Remove one buyer's lines whose product is deleted or gone. Returns how many went. */
export const pruneDeadCartLines = async (userId: string): Promise<number> => {
  if (!userId) return 0;
  const lines = await prisma.cart_items.findMany({
    where: { userId },
    select: { id: true, productId: true },
  });
  return deleteDeadLines(lines);
};

/**
 * The same rule across every cart, in id-cursor batches so one pass cannot load
 * the whole collection. The weekly cart cleanup job calls this; it is what makes
 * leaving an orphaned line alone until the next write acceptable.
 */
export const sweepOrphanedCartLines = async (batchSize = 500): Promise<number> => {
  let cursor: string | undefined;
  let deleted = 0;
  for (;;) {
    const lines = await prisma.cart_items.findMany({
      select: { id: true, productId: true },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (lines.length === 0) break;
    deleted += await deleteDeadLines(lines);
    if (lines.length < batchSize) break;
    cursor = lines[lines.length - 1].id;
  }
  return deleted;
};


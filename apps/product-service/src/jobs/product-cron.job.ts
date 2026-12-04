import prisma from "@packages/libs/prisma";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import cron from "node-cron";

export type ProductCleanupDeps = {
    prisma: any;
    recordJobRun: typeof recordJobRun;
};

export const runProductCleanup = async (
    deps: ProductCleanupDeps = { prisma, recordJobRun },
) => {
    const { prisma: db, recordJobRun: record } = deps;
    const started = Date.now();
    try {
        const now = new Date();
        // Products that appear in any order stay soft-deleted for good: the
        // order_items relation is Restrict, and those rows are the order's
        // product record. Only products nobody ever ordered are hard-deleted.
        const doomed = {
            isDeleted: true,
            deletedAt: { lte: now },
            orderItems: { none: {} },
        };
        const candidates = await db.products.findMany({
            where: doomed,
            select: { id: true },
        });
        const ids = candidates.map((product: { id: string }) => product.id);

        // Re-read before touching anything: a product revived between the
        // snapshot above and here is no longer doomed, and its cart and
        // wishlist rows must not be removed for a product that still exists.
        const stillDoomed =
            ids.length === 0
                ? []
                : (
                      await db.products.findMany({
                          where: { ...doomed, id: { in: ids } },
                          select: { id: true },
                      })
                  ).map((product: { id: string }) => product.id);

        // The dependent rows are removed explicitly, in the same run, instead
        // of trusting Prisma to emulate the schema's cascade inside a
        // deleteMany on MongoDB. Left behind, they point at a product that no
        // longer exists, and the cart reader dereferenced it: one dead product
        // broke that buyer's whole cart page.
        if (stillDoomed.length > 0) {
            await db.cart_items.deleteMany({ where: { productId: { in: stillDoomed } } });
            await db.wishlist_items.deleteMany({ where: { productId: { in: stillDoomed } } });
            // Reviews, analytics and stock reservations are not relations on
            // the product, so nothing cascades: left behind, a review stays
            // readable on the page of a product that no longer exists.
            await db.productReviews.deleteMany({ where: { productsId: { in: stillDoomed } } });
            await db.productAnalytics.deleteMany({ where: { productId: { in: stillDoomed } } });
            await db.stock_reservations.deleteMany({ where: { productId: { in: stillDoomed } } });
        }

        const result = await db.products.deleteMany({
            where: { ...doomed, id: { in: stillDoomed } },
        });
        await record("product_deletion_cleanup", {
            status: "Success",
            startedAt: new Date(started).toISOString(),
            durationMs: Date.now() - started,
            details: { deleted: result.count },
        });
    } catch (error: any) {
        console.log(error);
        await record("product_deletion_cleanup", {
            status: "Failed",
            startedAt: new Date(started).toISOString(),
            durationMs: Date.now() - started,
            error: error?.message || "Job failed",
        });
    }
};

cron.schedule("0 * * * *", async () => {
    if (!(await acquireCronLock("product-deletion-cleanup", 50 * 60 * 1000))) return;
    await runProductCleanup();
});

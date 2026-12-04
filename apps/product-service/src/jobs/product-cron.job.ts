import prisma from "@packages/libs/prisma";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import cron from "node-cron";

cron.schedule("0 * * * *", async () => {
    if (!(await acquireCronLock("product-deletion-cleanup", 50 * 60 * 1000))) return;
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
        const candidates = await prisma.products.findMany({
            where: doomed,
            select: { id: true },
        });
        const ids = candidates.map((product) => product.id);

        // The dependent rows are removed explicitly, in the same run, instead
        // of trusting Prisma to emulate the schema's cascade inside a
        // deleteMany on MongoDB. Left behind, they point at a product that no
        // longer exists, and the cart reader dereferenced it: one dead product
        // broke that buyer's whole cart page.
        if (ids.length > 0) {
            await prisma.cart_items.deleteMany({ where: { productId: { in: ids } } });
            await prisma.wishlist_items.deleteMany({ where: { productId: { in: ids } } });
        }

        const result = await prisma.products.deleteMany({ where: doomed });
        await recordJobRun("product_deletion_cleanup", {
            status: "Success",
            startedAt: new Date(started).toISOString(),
            durationMs: Date.now() - started,
            details: { deleted: result.count },
        });
    } catch (error: any) {
        console.log(error);
        await recordJobRun("product_deletion_cleanup", {
            status: "Failed",
            startedAt: new Date(started).toISOString(),
            durationMs: Date.now() - started,
            error: error?.message || "Job failed",
        });
    }
});

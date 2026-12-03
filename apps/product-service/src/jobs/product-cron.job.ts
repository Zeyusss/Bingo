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
        const result = await prisma.products.deleteMany({
            where: {
                isDeleted: true,
                deletedAt: { lte: now },
                orderItems: { none: {} },
            },
        });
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

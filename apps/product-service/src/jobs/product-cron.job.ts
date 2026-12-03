import prisma from "@packages/libs/prisma";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import cron from "node-cron";

cron.schedule("0 * * * *", async () => {
    if (!(await acquireCronLock("product-deletion-cleanup", 50 * 60 * 1000))) return;
    const started = Date.now();
    try {
        const now = new Date();
        const result = await prisma.products.deleteMany({
            where: {
                isDeleted: true,
                deletedAt: { lte: now },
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

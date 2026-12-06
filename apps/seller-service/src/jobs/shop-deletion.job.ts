import prisma from "@packages/libs/prisma";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { scheduleJob } from "@packages/libs/lifecycle";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";



console.log("Shop deletion service: SOFT DELETE ONLY mode - No permanent deletions will occur");

export type ShopDeletionDeps = {
    prisma: any;
    recordJobRun: typeof recordJobRun;
};

// Exported with its dependencies so the failure accounting can be tested: a
// run where every shop failed must not be recorded as a success.
export const runShopDeletion = async (
    deps: ShopDeletionDeps = { prisma, recordJobRun },
) => {
    const { prisma: db, recordJobRun: record } = deps;
    const started = Date.now();
    try {
        const now = new Date();
        console.log("Checking for shops whose deletion time has passed...");

        const shopsToProcess = await db.shops.findMany({
            where: {
                deletedAt: {
                    not: null,
                    lte: now
                },
                sellers: {
                    isDeleted: false
                }
            },
            include: {
                sellers: true
            }
        });

        let failed = 0;
        if (shopsToProcess.length > 0) {
            console.log(`Found ${shopsToProcess.length} shops whose deletion time has passed - blocking associated sellers`);

            for (const shop of shopsToProcess) {
                try {
                    // One transaction per shop: a crash between these writes
                    // must not leave a blocked seller with a live shop (or a
                    // deleted shop whose products still show up for buyers).
                    await db.$transaction(async (tx: any) => {
                        await tx.sellers.update({
                            where: { id: shop.sellerId },
                            data: {
                                isDeleted: true,
                                deletedAt: now
                            }
                        });

                        await tx.shops.update({
                            where: { id: shop.id },
                            data: {
                                isDeleted: true
                            }
                        });

                        await tx.products.updateMany({
                            where: withProductNotDeleted({ shopId: shop.id, }),
                            // deletedAt too: the product cleanup cron only
                            // hard-deletes products whose deletedAt has passed.
                            data: { isDeleted: true, deletedAt: now },
                        });
                    });

                    console.log(`Successfully blocked seller ${shop.sellerId} for shop ${shop.name} (ID: ${shop.id})`);
                } catch (error) {
                    failed += 1;
                    console.error(`Error blocking seller for shop ${shop.id}:`, error);
                }
            }

            console.log(
                `Completed seller blocking process. ${shopsToProcess.length - failed} of ${shopsToProcess.length} sellers blocked.`,
            );
        } else {
            console.log("No shops found whose deletion time has passed.");
        }


        const softDeletedShops = await db.shops.count({
            where: {
                OR: [
                    { isDeleted: true },
                    { deletedAt: { not: null } }
                ]
            }
        });

        const softDeletedSellers = await db.sellers.count({
            where: { isDeleted: true }
        });

        console.log(`Monitoring: ${softDeletedShops} shops soft-deleted, ${softDeletedSellers} sellers blocked (all data retained)`);

        // A run where every shop failed is not a success: record it as failed
        // so the failure is visible where job runs are read.
        await record("shop_deletion_processing", {
            status: failed === 0 ? "Success" : "Failed",
            startedAt: new Date(started).toISOString(),
            durationMs: Date.now() - started,
            details: { processed: shopsToProcess.length, failed },
            ...(failed > 0 && {
                error: `${failed} of ${shopsToProcess.length} shops could not be processed`,
            }),
        });
    } catch (error: any) {
        console.error("Error in seller blocking job:", error);
        await record("shop_deletion_processing", {
            status: "Failed",
            startedAt: new Date(started).toISOString(),
            durationMs: Date.now() - started,
            error: error?.message || "Job failed",
        });
    }
};

scheduleJob("shop-deletion-processing", "0 * * * *", async () => {
    if (!(await acquireCronLock("shop-deletion-processing", 50 * 60 * 1000))) return;
    await runShopDeletion();
});

console.log("Shop maintenance service initialized - SOFT DELETE ONLY policy active");

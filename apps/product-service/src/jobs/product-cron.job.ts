import prisma from "@packages/libs/prisma";
import { acquireCronLock } from "@packages/libs/cron-lock";
import { recordJobRun } from "@packages/libs/job-runs";
import { imagekit } from "@packages/libs/imagekit";
import { scheduleJob } from "@packages/libs/lifecycle";

export type ProductCleanupDeps = {
    prisma: any;
    recordJobRun: typeof recordJobRun;
    // Removes a file from ImageKit. Defaults to the real client.
    deleteImageFile?: (fileId: string) => Promise<unknown>;
};

const deleteFromImageKit = (fileId: string) => imagekit.deleteFile(fileId);

// The image rows of products that were just purged, and their ImageKit files.
//
// Hard-deleting a product does not cascade to its images (the relation is
// optional), so the rows and the files stayed behind. A file is only removed
// from ImageKit when no other row still uses its id (another product, another
// shop, an avatar): file ids are not unique per row, so one file can be shown
// from several places. Rows that an avatar points to are never deleted. If
// ImageKit refuses (other than "file not found"), that file's rows are kept so
// the leftover stays visible.
export const cleanupPurgedProductImages = async (
    db: any,
    purgedProductIds: string[],
    deleteImageFile: (fileId: string) => Promise<unknown>,
): Promise<{ rows: number; files: number; failed: number }> => {
    if (purgedProductIds.length === 0) return { rows: 0, files: 0, failed: 0 };
    const rows: Array<{ id: string; file_id: string }> = await db.images.findMany({
        where: {
            productsId: { in: purgedProductIds },
            shopAvatars: { none: {} },
            userAvatars: { none: {} },
        },
        select: { id: true, file_id: true },
    });
    if (rows.length === 0) return { rows: 0, files: 0, failed: 0 };

    const rowIds = rows.map((row) => row.id);
    const fileIds = [...new Set(rows.map((row) => row.file_id))];
    const stillUsed: Array<{ file_id: string }> = await db.images.findMany({
        where: { file_id: { in: fileIds }, id: { notIn: rowIds } },
        select: { file_id: true },
    });
    const shared = new Set(stillUsed.map((row) => row.file_id));

    const failedFiles = new Set<string>();
    let files = 0;
    for (const fileId of fileIds) {
        if (shared.has(fileId)) continue;
        try {
            await deleteImageFile(fileId);
            files++;
        } catch (error: any) {
            // The ImageKit SDK rejects with the response body, and puts the HTTP
            // status on a non-enumerable $ResponseMetadata. 404 means the file is
            // already gone, which is what this wants, so the rows can go.
            if (error?.$ResponseMetadata?.statusCode === 404) continue;
            failedFiles.add(fileId);
            console.log(`Could not delete ImageKit file ${fileId}: ${error?.message ?? error}`);
        }
    }

    const deletable = rows.filter((row) => !failedFiles.has(row.file_id)).map((row) => row.id);
    if (deletable.length > 0) {
        await db.images.deleteMany({ where: { id: { in: deletable } } });
    }
    return { rows: deletable.length, files, failed: failedFiles.size };
};

export const runProductCleanup = async (
    deps: ProductCleanupDeps = { prisma, recordJobRun },
) => {
    const { prisma: db, recordJobRun: record, deleteImageFile = deleteFromImageKit } = deps;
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
            // A "transferred" row is a marker, not a hold: it is often the only
            // row left for its session, and deleting it makes a session that
            // still holds units through another tab look untracked again. Those
            // rows are left in place even for a hard-deleted product.
            await db.stock_reservations.deleteMany({
                where: { productId: { in: stillDoomed }, state: { not: "transferred" } },
            });
        }

        const result = await db.products.deleteMany({
            where: { ...doomed, id: { in: stillDoomed } },
        });
        // Images go after the products: a product that failed to delete keeps
        // its pictures. A revived product (count below the list) is looked up so
        // only products that are really gone lose their images.
        let images = { rows: 0, files: 0, failed: 0 };
        try {
            let purged = stillDoomed;
            if (result.count !== stillDoomed.length) {
                const left = new Set<string>(
                    (
                        await db.products.findMany({
                            where: { id: { in: stillDoomed } },
                            select: { id: true },
                        })
                    ).map((product: { id: string }) => product.id),
                );
                purged = stillDoomed.filter((id: string) => !left.has(id));
            }
            images = await cleanupPurgedProductImages(db, purged, deleteImageFile);
        } catch (error: any) {
            // Best effort: the products are already gone and the job succeeded.
            console.log("Product image cleanup failed:", error);
        }
        await record("product_deletion_cleanup", {
            status: "Success",
            startedAt: new Date(started).toISOString(),
            durationMs: Date.now() - started,
            details: { deleted: result.count, imageRows: images.rows, imageFiles: images.files, imageFilesFailed: images.failed },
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

scheduleJob("product-deletion-cleanup", "0 * * * *", async () => {
    if (!(await acquireCronLock("product-deletion-cleanup", 50 * 60 * 1000))) return;
    await runProductCleanup();
});

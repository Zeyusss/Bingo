import prisma from "@packages/libs/prisma";
import { deleteVerificationFile } from "@packages/libs/imagekit/verification";
import { withProductNotDeleted } from "@packages/libs/mongo/unset";

// Retiring a seller identity - deleted, demoted to user, promoted to admin - has
// to take the shop with it. Only the seller row was being marked deleted, so the
// shop stayed listed and its products stayed buyable while nobody could sign in
// as the seller to fulfil the orders.
export const retireSeller = async (
  sellerId: string,
  opts: { purgeProducts: boolean } = { purgeProducts: false },
) => {
  const when = new Date();
  const seller = await prisma.sellers.findUnique({
    where: { id: sellerId },
    include: { shop: true },
  });
  if (!seller) return null;

  await prisma.$transaction(async (tx) => {
    await tx.sellers.update({
      where: { id: sellerId },
      data: { isDeleted: true, deletedAt: when },
    });
    if (!seller.shop) return;

    await tx.shops.update({
      where: { id: seller.shop.id },
      data: { isDeleted: true, deletedAt: when },
    });
    await tx.products.updateMany({
      where: withProductNotDeleted({ shopId: seller.shop.id, }),
      data: {
        isDeleted: true,
        // A deleted seller's products are meant to go away, so they get a purge
        // date. A demoted or promoted seller's listings are only hidden: with no
        // purge date the cleanup cron never destroys them, and restoring the
        // seller brings them back.
        deletedAt: opts.purgeProducts ? when : null,
      },
    });
  });

  // The identity documents go with the identity. They are private files, so a
  // retired seller's national ID must not stay on the CDN, where a leaked
  // signed link would outlive the account.
  const fileIds = [
    (seller as any).idFrontFileId,
    (seller as any).idBackFileId,
    (seller as any).personalFileId,
    (seller as any).contractFileId,
  ].filter((id): id is string => Boolean(id));
  for (const fileId of fileIds) {
    const removed = await deleteVerificationFile(fileId);
    if (!removed) {
      console.error(
        `Could not delete verification file ${fileId} of retired seller ${sellerId}; it needs removing by hand.`,
      );
    }
  }

  return seller;
};

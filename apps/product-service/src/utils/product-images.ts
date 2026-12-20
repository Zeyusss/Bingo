export type DesiredImage = { fileId: string; file_url: string };

export class ProductImagesError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const NOT_ATTACHED = () => [
  { productsId: null },
  { productsId: { isSet: false } },
];

/**
 * Set the full, ordered image list of an existing product.
 *
 * - A file already on the product stays; its position changes.
 * - A new file must be an upload this shop made that is not on a product yet
 *   (every upload is recorded when it is sent). Anything else is refused, so a
 *   shop cannot attach another shop's file.
 * - A file taken off the product is detached first. Its ImageKit file is deleted
 *   only when no other row uses it; if ImageKit refuses (other than "file not
 *   found") the detached row is kept as an unattached upload of the shop, so
 *   nothing is lost and nothing points at a missing file.
 */
export const applyProductImages = async (
  db: any,
  args: {
    productId: string;
    shopId: string;
    desired: DesiredImage[];
    deleteImageFile: (fileId: string) => Promise<unknown>;
  },
) => {
  const { productId, shopId, desired, deleteImageFile } = args;
  const desiredIds = desired.map((image) => image.fileId);
  if (new Set(desiredIds).size !== desiredIds.length) {
    throw new ProductImagesError(400, "The same image is listed twice.");
  }

  const current: Array<{ id: string; file_id: string }> = await db.images.findMany({
    where: { productsId: productId },
    select: { id: true, file_id: true },
  });
  const currentIds = new Set(current.map((row) => row.file_id));
  const added = desiredIds.filter((id) => !currentIds.has(id));

  let rows: Array<{ id: string; file_id: string; shopId: string | null; productsId: string | null }> = [];
  if (added.length > 0) {
    rows = await db.images.findMany({
      where: { file_id: { in: added } },
      select: { id: true, file_id: true, shopId: true, productsId: true },
    });
    for (const fileId of added) {
      const mine = rows.filter((row) => row.file_id === fileId);
      const usable =
        mine.length > 0 && mine.every((row) => row.shopId === shopId && !row.productsId);
      if (!usable) throw new ProductImagesError(400, "Invalid image.");
    }
  }

  // Attach the new uploads first, one row each. Another request can claim the
  // same upload in between (two of this shop's products at once): the
  // conditional update then matches nothing. In that case undo what this call
  // attached and stop before anything is removed, so no product is ever left
  // without images. The update names the row, not the file: an old database can
  // hold the same file twice for one shop, and a file-wide update would attach
  // both rows and then refuse, leaving the product holding the file anyway.
  const attached: string[] = [];
  for (const fileId of added) {
    const candidate = rows
      .filter((row) => row.file_id === fileId && row.shopId === shopId && !row.productsId)
      .sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    const result = candidate
      ? await db.images.updateMany({
          where: { id: candidate.id, OR: NOT_ATTACHED() },
          data: { productsId: productId },
        })
      : { count: 0 };
    if (result.count !== 1) {
      for (const done of attached) {
        await db.images.updateMany({
          where: { file_id: done, productsId: productId },
          data: { productsId: null },
        });
      }
      // What this branch knows, and what it does not. It knows the file is not free to attach for
      // this shop: either another of this shop's products holds it, or the row belongs to another
      // shop (or to no row of this shop at all), and the read above cannot tell those apart - the
      // candidate is a row with this file_id, this shopId and no product, so an empty match says
      // only that no such row exists. So the sentence names both causes and offers only routes that
      // work for either of them, rather than asserting a product it cannot identify. It does not
      // say "reload", because a reload re-reads the same form against the same conflict and nothing
      // about reloading detaches the image. And it no longer sends the seller to remove the image
      // from the product that has it: when the holder is another shop's product, that product is not
      // a page this seller can open, so the route existed for one cause and not the other. Support is
      // named in words and not linked - seller-ui has no support route - which is how the rest of the
      // seller's screens say it (verification/VerificationStatusCard.tsx records the dead link that
      // taught them).
      throw new ProductImagesError(
        409,
        "This image was not added: it is already attached to another product, or it is not one of this shop's uploads. Choose a different image. If you think it should be yours, contact support.",
      );
    }
    attached.push(fileId);
  }

  // Order.
  for (let index = 0; index < desiredIds.length; index++) {
    await db.images.updateMany({
      where: { file_id: desiredIds[index], productsId: productId },
      data: { position: index },
    });
  }

  // Take the others off.
  const removed = current.filter((row) => !desiredIds.includes(row.file_id));
  let filesDeleted = 0;
  let filesKept = 0;
  const removedFileIds = [...new Set(removed.map((row) => row.file_id))];
  if (removed.length > 0) {
    await db.images.updateMany({
      where: { id: { in: removed.map((row) => row.id) } },
      data: { productsId: null, position: null, shopId },
    });
  }
  for (const fileId of removedFileIds) {
    const rowIds = removed.filter((row) => row.file_id === fileId).map((row) => row.id);
    const others = await db.images.findMany({
      where: { file_id: fileId, id: { notIn: rowIds } },
      select: { id: true },
    });
    const avatar = await db.images.findMany({
      where: { id: { in: rowIds }, OR: [{ shopAvatars: { some: {} } }, { userAvatars: { some: {} } }] },
      select: { id: true },
    });
    if (avatar.length > 0) continue;
    if (others.length === 0) {
      try {
        await deleteImageFile(fileId);
      } catch (error: any) {
        if (error?.$ResponseMetadata?.statusCode !== 404) {
          filesKept++;
          console.log(`Could not delete ImageKit file ${fileId}: ${error?.message ?? error}`);
          continue;
        }
      }
      filesDeleted++;
    }
    await db.images.deleteMany({ where: { id: { in: rowIds } } });
  }

  return { added: added.length, removed: removed.length, filesDeleted, filesKept };
};

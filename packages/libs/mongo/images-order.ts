// Product images are shown in the order the seller set. `position` is written
// when the product is created, when a seller edits or reorders the images, and
// for older rows by scripts/backfill-image-positions.mjs. It has to be there:
// MongoDB sorts a missing field before every number, so a row without one would
// come out as the product's main image. id order breaks a tie.
export const orderedImages = {
  orderBy: [{ position: "asc" as const }, { id: "asc" as const }],
};

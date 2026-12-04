// Product images are shown in the order the seller set. `position` is written
// when a seller reorders (or edits) the images; older rows have none, and a
// product's rows are either all positioned or none, so id order (the order they
// were added) is the fallback.
export const orderedImages = {
  orderBy: [{ position: "asc" as const }, { id: "asc" as const }],
};

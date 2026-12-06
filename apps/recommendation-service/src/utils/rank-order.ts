// The order the scorer produced, applied to the rows a read gave back.
//
// The score is computed in this service and stored as an ordered id list
// (row 370). The read that turns those ids into rows cannot carry that order:
// `findMany({ where: { id: { in: [...] } } })` has no ORDER BY that means "the
// order of the list I passed", so the shelf arrived in whatever order the
// database returned - and the homepage draws the first eight, so the best match
// could sit past the cut with nothing failing.
//
// Reordering here rather than in the query also drops the ids the read did not
// return (a product that went inactive between the score and the read), so the
// shelf cannot carry a hole where a delisted product used to be.

export const inRankedOrder = <T extends { id: string }>(
  rows: T[],
  rankedIds: string[],
): T[] => {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered: T[] = [];
  for (const id of rankedIds) {
    const row = byId.get(id);
    if (row) ordered.push(row);
  }
  return ordered;
};

// The page an order list should move to after a fetch, or null to stay.
//
// Only loaded data can say the current page is past the end. The first version
// of this clamp read the screen's fallback object instead - the one it renders
// when there is no data yet - and that object says totalPages: 1. On
// react-query 5 a changed query key has no data until the new fetch resolves, so
// during every page change totalPages read 1, the clamp fired, and the page-2
// request was abandoned with the pager snapping back to page 1: paging was
// impossible. Hence the undefined arm below, which is not defensive padding but
// the fix.
export const pageToClamp = (
  page: number,
  totalPages: number | undefined
): number | null => {
  if (totalPages === undefined) return null;
  // No rows at all: the empty list is page 1 and there is nothing to clamp to.
  if (totalPages < 1) return null;
  return page > totalPages ? totalPages : null;
};

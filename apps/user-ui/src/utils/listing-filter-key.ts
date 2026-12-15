// What a listing page's filter state means, as one string.
//
// The pages that list products write their filters into the URL from an effect
// keyed on that state, and the state is mostly arrays. An effect keyed on an
// array is keyed on its identity, so a re-render that hands back an equal but
// newly built array re-arms the effect: the effect writes the URL, the URL
// change re-renders the page, and the page builds the arrays again. That is the
// "Maximum update depth exceeded" loop /products hit in CI and that /trending
// and /todays-deals still had.
//
// A key over the contents is the fix for the re-arming half. It is not the whole
// fix on its own: the URL write also has to be a no-op when the query string
// already says what it would say, which is `sameFilters` in ./same-filters -
// the two protections cover different things and neither substitutes for the
// other. /products carries both and is the pattern these pages follow.
export const listingFilterKey = (
  parts: ReadonlyArray<string | number | ReadonlyArray<string | number>>
): string =>
  parts
    .map((part) => (Array.isArray(part) ? part.join(",") : String(part)))
    .join("|");

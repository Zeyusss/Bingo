/**
 * What a query has actually told the page, in five answers.
 *
 * Every page in this tree answers the same question its own way, and the two shapes that
 * go wrong are the same shape twice:
 *
 *   - `!loading && !error` is exactly "paused". A paused query is not loading, not
 *     errored and has no data, so an empty arm guarded that way states a fact the read
 *     has not earned: a seller in an outage reads "No payments found", an admin reads
 *     "Nothing is waiting. Requests appear here the moment a seller asks."
 *   - `isLoading ? "reading" : "could not be read"` makes not-loading mean failed, so a
 *     paused figure prints "could not be read" beside figures that are simply absent.
 *
 * Both are the same defect one level down: a page asking a boolean whether the read has
 * an answer. A query in react-query v5 carries `fetchStatus` beside `status` precisely
 * because a paused read is a third thing - `status: "pending"` with `fetchStatus:
 * "paused"` - and `isLoading` is `isPending && isFetching`, so it is false for a paused
 * read and for a disabled one alike.
 *
 * The order below is the rule, and it is the whole point of the module:
 *
 *   1. Data present is an answer, whatever the fetch is doing. A paused *refetch* on
 *      data a page already has is a settled read with a stale window, not a page that
 *      has heard nothing - `RevenueChart` carries the same note for its own chart.
 *   2. No data and `fetchStatus: "paused"` is `paused`. This arm is load-bearing for
 *      exactly one shape: a paused retry after an error, which would otherwise fall to
 *      the failed arm and tell a seller their figures could not be read when nothing has
 *      been refused. The other paused shapes reach the same answer through rule 5, so
 *      the two arms agree by construction rather than by luck - but they are not two
 *      proofs, and the spec says which case pins which.
 *   3. No data, a fetch in flight, is `reading`. `isLoading` is `isPending &&
 *      isFetching`, so this arm and rule 5 divide the no-data world between them. On the
 *      order of 2 and 3: no case can tell the two orders apart, because a fetch cannot be
 *      in flight and paused at once. Reordering them and seeing every case stay green is
 *      not evidence the order is right - it is the absence of a case that could see the
 *      difference.
 *   4. No data and an error is `failed`.
 *   5. No data, nothing in flight and no error is `paused` too: nothing has answered and
 *      nothing is coming until something changes. A disabled query, an idle query and a
 *      paused first fetch all land here, and the honest word for all three is the same
 *      one, because the page must not claim an empty result on any of them.
 *
 * `isEmpty` decides between `empty` and `settled` for the data a query carries. It is
 * the caller's, because only the caller knows whether `{ rows: [] }` is an empty list or
 * a settled object, and a shared guess would be a sixth state nobody asked for.
 */
export type ReadState = "reading" | "paused" | "failed" | "empty" | "settled";

export type QueryReading = {
  /** react-query v5's `isPending`; `status: "pending"`. */
  isPending?: boolean;
  /** `isPending && isFetching`. False for a paused read, which is the reason this module exists. */
  isLoading?: boolean;
  isError?: boolean;
  /** `"fetching" | "paused" | "idle"`. Only `paused` changes the answer. */
  fetchStatus?: string;
  data?: unknown;
};

export const readStateOf = (
  query: QueryReading,
  isEmpty?: (data: unknown) => boolean,
): ReadState => {
  if (query.data !== undefined && query.data !== null) {
    return isEmpty && isEmpty(query.data) ? "empty" : "settled";
  }
  if (query.fetchStatus === "paused") return "paused";
  // `isLoading` is `isPending && isFetching`, so it is the field that says a fetch is in
  // flight. `isPending` alone is also true for a disabled query, which has nothing coming
  // and must not read as reading: it falls through to the paused answer below.
  if (query.isLoading || (query.isPending && query.fetchStatus === "fetching")) return "reading";
  if (query.isError) return "failed";
  return "paused";
};

/**
 * Whether the answer on screen comes from a read that has since paused.
 *
 * Data present wins over the fetch in rule 1, and that is right for a page saying what it
 * holds - but a page showing money must not print a figure as current while the refetch
 * that would refresh it is paused. The state alone cannot tell those apart: a settled read
 * and a settled-but-paused read are both `settled`. `fetchStatus` is the only field that
 * can, and this is where a caller reads it. A caller that shows a figure asks this and
 * says "as of" when it answers true.
 */
export const readStateIsStale = (query: QueryReading): boolean =>
  (query.data !== undefined && query.data !== null) && query.fetchStatus === "paused";

/** Whether the read has answered - which is what a page may state a fact about. */
export const readStateHasAnswer = (state: ReadState): boolean =>
  state === "empty" || state === "settled";

/**
 * Whether the page should say the read has not answered yet, in the waiting voice rather
 * than the failure one. `paused` belongs here: the seller is owed a sentence about the
 * request, not a sentence about their account.
 */
export const readStateIsWaiting = (state: ReadState): boolean =>
  state === "reading" || state === "paused";

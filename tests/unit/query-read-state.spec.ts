import {
  readStateHasAnswer,
  readStateIsStale,
  readStateIsWaiting,
  readStateOf,
  type QueryReading,
} from "@packages/utils/query-read-state";

/**
 * The five answers, and the one case that stops the class coming back.
 *
 * The shapes below are the ones the tree actually hands a page: react-query v5 sets
 * `isPending` for a paused first fetch, `isLoading` is `isPending && isFetching` so it is
 * false there, and `fetchStatus` is the only field that says a read is paused rather than
 * simply absent.
 */
const query = (over: Partial<QueryReading>): QueryReading => ({
  isPending: false,
  isLoading: false,
  isError: false,
  fetchStatus: "idle",
  ...over,
});

describe("readStateOf", () => {
  it("says reading while a fetch is in flight and nothing has arrived", () => {
    expect(readStateOf(query({ isPending: true, isLoading: true, fetchStatus: "fetching" }))).toBe(
      "reading",
    );
  });

  it("says paused for a paused first fetch, which is pending and not loading", () => {
    expect(readStateOf(query({ isPending: true, isLoading: false, fetchStatus: "paused" }))).toBe(
      "paused",
    );
  });

  it("says failed for an error with nothing to show", () => {
    expect(readStateOf(query({ isError: true }))).toBe("failed");
  });

  it("says empty for data the caller calls empty, and settled for data it does not", () => {
    const isEmpty = (data: unknown) => Array.isArray((data as { rows?: unknown[] })?.rows) && (data as { rows: unknown[] }).rows.length === 0;
    expect(readStateOf(query({ data: { rows: [] } }), isEmpty)).toBe("empty");
    expect(readStateOf(query({ data: { rows: [{ id: 1 }] } }), isEmpty)).toBe("settled");
  });

  it("treats a paused refetch on data already shown as settled, not as a page that heard nothing", () => {
    expect(readStateOf(query({ data: { rows: [] }, fetchStatus: "paused" }), () => true)).toBe("empty");
    expect(readStateOf(query({ data: { rows: [{ id: 1 }] }, fetchStatus: "paused" }))).toBe("settled");
  });

  it("says paused, not failed and not empty, for a query with no data, no fetch and no error", () => {
    expect(readStateOf(query({}))).toBe("paused");
  });
});

describe("a paused read is never reported as an answer", () => {
  // Every paused shape a page can meet must answer `paused`, and a page may not state an
  // empty or failed fact on any of them. They are not four proofs of one arm, and this
  // list says which is which rather than letting four cases look like four proofs:
  //
  //   - the paused retry after an error is the ONLY shape the paused arm can satisfy.
  //     Without that arm it reaches the failed arm and reads "could not be read", which
  //     is the sentence this module exists to stop.
  //   - the paused first fetch, the disabled query and the idle query reach `paused`
  //     through the fall-through (rule 5), because no data has arrived and nothing is in
  //     flight. They are here because they must never read as empty or failed, not
  //     because each one exercises the arm.
  //
  // Measured, one mutation at a time: removing the paused arm reds exactly one case (the
  // retry after an error); making the fall-through `failed` reds the other three;
  // trusting `isPending` for reading reds the disabled query; dropping rule 1 reds the
  // two data-present cases; and moving the loading arm above the paused arm reds
  // nothing, which is why the header calls that order belt-and-braces instead of
  // load-bearing.
  const pausedShapes: Array<[string, QueryReading, "the paused arm" | "the fall-through"]> = [
    ["a paused retry after an error", query({ isError: true, fetchStatus: "paused" }), "the paused arm"],
    ["a paused first fetch", query({ isPending: true, isLoading: false, fetchStatus: "paused" }), "the fall-through"],
    ["a disabled query that has not run", query({ isPending: true, isLoading: false, fetchStatus: "idle" }), "the fall-through"],
    ["an idle query with no data", query({}), "the fall-through"],
  ];

  it.each(pausedShapes)("%s reads as paused, never as empty or failed (%s)", (_name, reading, _arm) => {
    const state = readStateOf(reading, () => true);
    expect(state).toBe("paused");
    expect(readStateHasAnswer(state)).toBe(false);
    expect(readStateIsWaiting(state)).toBe(true);
  });

  it("pins the paused arm on its own: an error with a paused retry is not a failed read", () => {
    // The shape the arm exists for, asserted apart from the list so a change that deletes
    // the arm reds one case with one name rather than a table entry whose reason is a
    // comment.
    const reading = query({ isError: true, fetchStatus: "paused" });
    expect(readStateOf(reading, () => true)).toBe("paused");
  });

  it("says a paused refetch on data already shown is stale, which the state alone cannot say", () => {
    // The half the five answers cannot carry: a page showing money reads `settled` here,
    // exactly as it does for a fresh read, and only this function can tell them apart.
    const shown = { rows: [{ id: 1 }] };
    expect(readStateOf(query({ data: shown, fetchStatus: "paused" }))).toBe("settled");
    expect(readStateIsStale(query({ data: shown, fetchStatus: "paused" }))).toBe(true);
    expect(readStateIsStale(query({ data: shown, fetchStatus: "idle" }))).toBe(false);
    expect(readStateIsStale(query({ data: shown, fetchStatus: "fetching" }))).toBe(false);
    // No data is not stale data: there is nothing on screen to be out of date.
    expect(readStateIsStale(query({ fetchStatus: "paused" }))).toBe(false);
  });

  it("lets only empty and settled carry an answer", () => {
    expect(readStateHasAnswer("empty")).toBe(true);
    expect(readStateHasAnswer("settled")).toBe(true);
    expect(readStateHasAnswer("reading")).toBe(false);
    expect(readStateHasAnswer("failed")).toBe(false);
    expect(readStateHasAnswer("paused")).toBe(false);
  });
});

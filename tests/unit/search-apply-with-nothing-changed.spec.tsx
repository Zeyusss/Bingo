/**
 * @jest-environment jsdom
 */
// Apply asks the page a question the bar does not ask: has the buyer changed anything since this page
// opened? Two predicates, two questions, and collapsing them has broken this page in both directions.
//
// `hasChosenFilter` is the bar's - is a chosen filter worth a navigation on its own? It ignores
// `inStock` because that defaults to true, and a guard built on a value that is always present would
// always pass. `filtersDifferFromDefaults` is Apply's - has anything changed since arrival? Unticking
// "in stock only" is a change, so Apply has to navigate for it, and asking the bar's question here
// made that untick a no-op: the modal closed and the URL never moved.
//
// The cases below are the arms that matter: nothing changed does not navigate, a chosen filter does,
// and an unticked default does. The first would pass on a predicate that always said "nothing
// changed", which is why the other two are here.
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  // Read off the global rather than a module constant: the factory is hoisted above this file's
  // declarations, so a closure over one would be a temporal-dead-zone error. Each case sets the URL
  // it is about; a case that does not care gets the empty one.
  useSearchParams: () => (global as any).__searchParams ?? new URLSearchParams(),
  usePathname: () => "/search",
}));

const get = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), post: jest.fn() },
}));

import SearchPage from "../../apps/user-ui/src/app/(routes)/search/page";

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).__searchParams = new URLSearchParams();
  get.mockResolvedValue({
    data: {
      success: true,
      products: [],
      pagination: { currentPage: 1, totalPages: 1, totalResults: 0, hasNext: false, hasPrev: false },
      filters: { categories: [], brands: [], priceRange: { min: 0, max: 0, average: 0 }, tags: [], sortOptions: [] },
    },
  });
});

afterEach(cleanup);

it("does not navigate when Apply is pressed with nothing changed", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(SearchPage)));

  // The page's own filter button, not the bar's.
  fireEvent.click(screen.getByText("Filters"));
  fireEvent.click(await screen.findByText("Apply Filters"));

  // The modal closing is the fact the handler produces, so waiting for it proves the click was
  // handled - an assertion that push was never called passes just as well before the handler runs.
  await waitFor(() => expect(screen.queryByText("Apply Filters")).toBeNull());
  expect(push).not.toHaveBeenCalled();
});

it("still searches when the buyer did choose a filter", async () => {
  // The control for the guard: a predicate that answered "nothing chosen" to everything would pass
  // the case above and take the modal's Apply away from a buyer who did choose something.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(SearchPage)));

  fireEvent.click(screen.getByText("Filters"));
  const minPrice = (await screen.findAllByPlaceholderText("0"))[0];
  fireEvent.change(minPrice, { target: { value: "100" } });
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(push).toHaveBeenCalled());
  expect(String(push.mock.calls[0][0])).toContain("minPrice=100");
});

it("navigates when the buyer unticks a filter whose default is on", async () => {
  // The case the shared predicate could not pass. `hasChosenFilter` ignores `inStock` on purpose,
  // because it defaults to true - so asking the bar's question in the page made unticking "in stock
  // only" a no-op, and a filter the buyer set never reached the page. Two questions, two predicates.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(SearchPage)));

  fireEvent.click(screen.getByText("Filters"));
  fireEvent.click(await screen.findByLabelText("In Stock Only"));
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(push).toHaveBeenCalled());
  expect(String(push.mock.calls[0][0])).toContain("inStock=false");
});

it("searches on arrival with nothing chosen, so a bare /search still lists products", async () => {
  // The other half of the decision, pinned so it cannot be re-guarded: the page searches on mount
  // with no query and no filters. A guard here was tried and refused - a bare /search would have
  // nothing to send, so it would not search, and the buyer would get the empty state this whole
  // thread began with. Apply is the only place that asks whether anything changed.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(SearchPage)));

  const searched = () =>
    get.mock.calls.map((call: any[]) => String(call[0])).find((url: string) => url.includes("search-advanced"));

  await waitFor(() => expect(searched()).toBeDefined());
});

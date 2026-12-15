/**
 * @jest-environment jsdom
 */
// The search page asks three questions about the buyer's filters, and they are three questions with
// three names. Collapsing any two of them has broken this page twice, in opposite directions:
//
// 1. `hasChosenFilter`, the bar's - is a chosen filter worth a navigation on its own? It ignores
//    `inStock` because that defaults to true, and a guard built on a value that is always present
//    would always pass.
// 2. `filtersDifferFromDefaults`, the page's Apply - has the buyer changed anything since arriving?
//    Unticking "in stock only" is a change, so Apply has to navigate for it. Asking the bar's
//    question here made that untick a no-op: the URL never moved.
// 3. `hasFiltersToSend`, the fetch condition - is there anything to send the server? A boolean
//    `false` is an answer here, not an absence. Testing truthiness instead meant a URL whose only
//    filter was `inStock=false` never searched, and the buyer got the empty state for a filter the
//    page had not asked about.
//
// The three are kept apart on purpose. If one of them is wrong, exactly one behaviour goes wrong;
// shared, they go wrong together and the page loses a control while the tests stay green. The cases
// below are the four arms: nothing changed does not navigate, a chosen filter does, an unticked
// default does, and an in-stock-only URL searches.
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

it("searches when the URL's only filter is in-stock off", async () => {
  // Arriving at a URL whose only filter is `inStock=false` is a search: the buyer asked for the
  // out-of-stock items to be excluded, and the server needs to hear it. The effect that decides
  // whether to fetch tested truthiness, and `false` is falsy, so the page rendered the empty state
  // for a filter it never sent - the same defect as #1871, one predicate over.
  (global as any).__searchParams = new URLSearchParams("inStock=false");
  get.mockResolvedValue({
    data: {
      success: true,
      products: [
        {
          id: "p1", title: "Silver Ring", slug: "silver-ring", sale_price: 100, regular_price: 120,
          images: [{ url: "https://example.com/ring.png" }], Shop: { id: "s1", name: "Shop", avatar: "" },
          ratings: 4, stock: 2, category: "rings", tags: [],
        },
      ],
      pagination: { currentPage: 1, totalPages: 1, totalResults: 1, hasNext: false, hasPrev: false },
      filters: { categories: [], brands: [], priceRange: { min: 0, max: 0, average: 0 }, tags: [], sortOptions: [] },
    },
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(SearchPage)));

  // The page makes other requests on mount, so this looks for the search itself rather than the
  // first call: `calls[0]` is the popular-products strip.
  const searched = () =>
    get.mock.calls.map((call: any[]) => String(call[0])).find((url: string) => url.includes("search-advanced"));

  await waitFor(() => expect(searched()).toBeDefined());
  expect(searched()).toContain("inStock=false");
  await waitFor(() => expect(screen.queryByText("No products found")).toBeNull());
});

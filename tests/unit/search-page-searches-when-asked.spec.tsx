/**
 * @jest-environment jsdom
 */
// The search page, on load: it searched when nobody had asked for one.
//
// Its effect ran `performSearch` when the query existed or when "any filter" was truthy and not
// 'relevance' - and `inStock` defaults to true, so the condition was always true and every mount made
// a request. The predicate is now the one the search bar uses, in `utils/search-params.ts`, so the page
// and the bar answer the same question the same way.
//
// The cases are the three states the page can mount in: nothing chosen, a query, and a filter the buyer
// can only have chosen deliberately. The first is the defect; the other two are what must keep working.
import React from "react";
import { act, render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let currentParams = new URLSearchParams();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => currentParams,
  usePathname: () => "/search",
}));

const mockGet = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => mockGet(...args), post: jest.fn() },
}));

import SearchPage from "../../apps/user-ui/src/app/(routes)/search/page";

const searches = () =>
  mockGet.mock.calls.filter(([url]) => String(url).startsWith("/product/api/search-advanced"));

beforeEach(() => {
  jest.clearAllMocks();
  currentParams = new URLSearchParams();
  mockGet.mockResolvedValue({
    data: { success: true, products: [], pagination: { currentPage: 1, totalPages: 1, totalResults: 0, hasNext: false, hasPrev: false } },
  });
});

afterEach(cleanup);

it("lists products on a bare mount, with no query and no filters", async () => {
  // The case that was missing, and its absence shipped an empty page: /search with nothing chosen is
  // the browse page. `searchAdvanced` builds its where from the active status and shop visibility, so
  // the request this mount makes is what fills the body - a guard that decided not to search left the
  // heading promising products and the empty state telling the buyer to adjust filters they never set.
  currentParams = new URLSearchParams("inStock=true&sortBy=relevance");

  mockGet.mockResolvedValue({
    data: {
      success: true,
      products: [{ id: "p1", title: "Lamp", slug: "lamp", sale_price: 100, regular_price: 120, images: [], Shop: { id: "s1", name: "Shop", avatar: "" }, ratings: 4, stock: 3, category: "home", tags: [] }],
      pagination: { currentPage: 1, totalPages: 1, totalResults: 1, hasNext: false, hasPrev: false },
    },
  });

  // The product card reads the signed-in user through react-query, so the tree needs a client; the
  // page itself does not, which is why the other two cases render without one.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    render(
      React.createElement(QueryClientProvider, { client }, React.createElement(SearchPage)),
    );
  });

  // The request, which is the spine of the case: `performSearch` calls axios synchronously before its
  // first await, so a search the effect made has already been issued when `act` returns.
  expect(searches()).toHaveLength(1);
  expect(String(searches()[0][0])).toContain("page=1");
  expect(String(searches()[0][0])).not.toContain("query=");

  // And the state it settles in, from the payload rather than from first-render text: the count line
  // reads what the response said, so it cannot pass before the response lands.
  expect(await screen.findByText("1 products found")).toBeTruthy();
  expect(screen.queryByText("Searching...")).toBeNull();
});

it("searches when there is a query", async () => {
  currentParams = new URLSearchParams("q=lamp&inStock=true");

  render(React.createElement(SearchPage));

  await waitFor(() => expect(searches()).toHaveLength(1));
  expect(String(searches()[0][0])).toContain("query=lamp");
});

it("searches a filter-only URL, which a buyer can only reach by choosing it", async () => {
  currentParams = new URLSearchParams("categories=home-decor&inStock=true&sortBy=relevance");

  render(React.createElement(SearchPage));

  await waitFor(() => expect(searches()).toHaveLength(1));
  expect(String(searches()[0][0])).toContain("categories=home-decor");
});

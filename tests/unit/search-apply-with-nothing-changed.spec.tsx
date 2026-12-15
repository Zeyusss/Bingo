/**
 * @jest-environment jsdom
 */
// Apply in the page's own filter modal, with nothing changed, moves the URL.
//
// The UI reviewer saw it on #1871 and asked whether the cut introduced it. This case answers that with
// a reproduction rather than a reading: the page's own `SearchFiltersModal` is wired to
// `handleApplyFilters`, which calls `handleSearch(query, filters)`, which builds the URL from the
// current filters and pushes it - and `appendSearchFilters` writes booleans unconditionally, so the
// default state produces `page=1&inStock=true`. None of those three are touched by #1871; the case is
// here so the defect has a name and a failing home instead of living in a review thread.
import React from "react";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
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

it("moves the URL to page=1&inStock=true when Apply is pressed with nothing changed", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(SearchPage)));

  // The page's own filter button, not the bar's.
  fireEvent.click(screen.getByText("Filters"));
  fireEvent.click(await screen.findByText("Apply Filters"));

  expect(push).toHaveBeenCalled();
  expect(String(push.mock.calls[0][0])).toBe("/search?page=1&inStock=true");
});

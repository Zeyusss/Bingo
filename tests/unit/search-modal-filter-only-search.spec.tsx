/**
 * @jest-environment jsdom
 */
// Picking a filter in the header's search modal and pressing Apply closed the modal and did
// nothing: no URL change, no request. The handler was wired - it called handleSearch - and
// handleSearch returned early because the search box was empty, so a buyer who wanted "Home Decor,
// whatever matches" got silence and a badge saying a filter was on.
//
// The search page already answers a filter-only URL, so what is pinned here is the caller: a
// filter-only apply navigates to /search carrying the filter and no `q`, and an apply with neither
// text nor a filter still does nothing - that second case is the guard's actual job.
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/products",
}));

const mockGet = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => mockGet(...args), post: jest.fn() },
}));

import AdvancedSearchBar from "../../apps/user-ui/src/shared/components/search/AdvancedSearchBar";

// One reply shape serves both callers: the suggestion box and the modal's filter data.
const reply = {
  data: {
    success: true,
    products: [],
    categories: [],
    filters: {
      categories: [
        { name: "Home Decor", value: "home-decor", count: 4 },
        { name: "Jewellery", value: "jewellery", count: 5 },
      ],
      brands: [],
      priceRange: { min: 80, max: 80, average: 80 },
      tags: [],
      sortOptions: [{ value: "relevance", label: "Relevance" }],
    },
  },
};

const openFilters = async () => {
  fireEvent.click(screen.getByTitle("Filters"));
  await waitFor(() => expect(screen.getByText("Home Decor")).toBeTruthy());
};

beforeEach(() => {
  mockGet.mockResolvedValue(reply);
});

afterEach(() => {
  cleanup();
  mockPush.mockReset();
  mockGet.mockReset();
});

it("navigates to /search with the filter and without q when only a filter is chosen", async () => {
  render(<AdvancedSearchBar />);
  await openFilters();

  fireEvent.click(screen.getByText("Home Decor"));
  fireEvent.click(screen.getByText("Apply Filters"));

  expect(mockPush).toHaveBeenCalledTimes(1);
  const url = String(mockPush.mock.calls[0][0]);
  expect(url.startsWith("/search?")).toBe(true);
  expect(url).toContain("categories=home-decor");
  expect(url).not.toContain("q=");
});

it("still does nothing when there is neither text nor a filter", async () => {
  render(<AdvancedSearchBar />);
  await openFilters();

  fireEvent.click(screen.getByText("Apply Filters"));

  expect(mockPush).not.toHaveBeenCalled();
});

// The guard above lets a filter-only apply through, and the recent-searches write sat under it
// unconditionally: the empty string went into the list, the list renders whenever it has entries,
// and the row it produced is a button calling the same handler with no text. Neither case above
// looks at the stored list, which is why #1770 did not catch it. This one asserts the list is
// unchanged rather than merely that "" is absent.
it("leaves the recent searches alone when the apply carries no text", async () => {
  window.localStorage.setItem("recentSearches", JSON.stringify(["vase"]));
  render(<AdvancedSearchBar />);
  await openFilters();

  fireEvent.click(screen.getByText("Home Decor"));
  fireEvent.click(screen.getByText("Apply Filters"));

  expect(mockPush).toHaveBeenCalledTimes(1);
  expect(JSON.parse(window.localStorage.getItem("recentSearches") || "[]")).toEqual(["vase"]);
});

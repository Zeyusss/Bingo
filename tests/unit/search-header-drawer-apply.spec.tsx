/**
 * @jest-environment jsdom
 */
// The search page has two filter drawers that render identically - the page's own, and the header
// bar's. They used to ask different questions of the same buyer action: the page's Apply compared
// against the state the page opened in, while the header bar's Apply ran `hasChosenFilter`, which
// ignores `inStock` on purpose. So unticking "in stock only" in the header drawer closed it and did
// nothing, while the drawer's own badge counted the untick - one screen disagreeing with itself.
//
// The bar now delegates: with an `onSearch` prop it hands the filters to the page and the page
// decides, because the page owns the state the buyer arrived with. These cases pin both halves, and
// the second defect with them - picking a category used to push a URL that claimed a filter the grid
// never applied, because the push moved nothing in the effect's dependencies.
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The page reads the address now, so a push has to land somewhere: this is the router's own
// behaviour, one navigation later, and without it these cases would be asserting against a page
// that was told about a URL and never shown one.
const listeners: Array<() => void> = [];
const push = jest.fn((url: string) => {
  const query = String(url).includes("?") ? String(url).split("?")[1] : "";
  (global as any).__searchParams = new URLSearchParams(query);
  listeners.forEach((listener) => listener());
});

// A render prop rather than an element: the same element identity would let React skip the child,
// and the page would be told the address changed without being asked to render again.
const Address = ({ children }: { children: () => React.ReactNode }) => {
  const [, bump] = React.useState(0);
  React.useEffect(() => {
    const listener = () => bump((n) => n + 1);
    listeners.push(listener);
    return () => {
      const at = listeners.indexOf(listener);
      if (at >= 0) listeners.splice(at, 1);
    };
  }, []);
  return <>{children()}</>;
};
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => (global as any).__searchParams ?? new URLSearchParams(),
  usePathname: () => "/search",
}));

const get = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), post: jest.fn() },
}));

import SearchPage from "../../apps/user-ui/src/app/(routes)/search/page";
import AdvancedSearchBar from "../../apps/user-ui/src/shared/components/search/AdvancedSearchBar";

const productPage = (over: any = {}) => ({
  data: {
    success: true,
    products: [],
    pagination: { currentPage: 1, totalPages: 1, totalResults: 0, hasNext: false, hasPrev: false },
    filters: { categories: [], brands: [], priceRange: { min: 0, max: 0, average: 0 }, tags: [], sortOptions: [] },
    ...over,
  },
});

// The modal reads `response.data.filters`, and it renders `sortOptions` whether or not there are any,
// so every facet the shape declares has to be present or the drawer throws before a case can click.
const filterFacets = {
  data: {
    filters: {
      categories: [{ name: "Pottery", value: "pottery", count: 3 }],
      brands: [],
      priceRange: { min: 0, max: 1000, average: 50 },
      tags: [],
      sortOptions: [{ name: "Relevance", value: "relevance" }],
    },
  },
};

const searched = () =>
  get.mock.calls
    .map((call: any[]) => String(call[0]))
    .filter((url: string) => url.includes("search-advanced"));

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).__searchParams = new URLSearchParams();
  get.mockImplementation((url: string) =>
    Promise.resolve(url.includes("search-filters") ? filterFacets : productPage()),
  );
});

afterEach(cleanup);

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(Address, { children: () => React.createElement(SearchPage) }),
    ),
  );
};

// The header's funnel icon, not the page's "Filters" button: the bar's drawer is the one that used
// to throw the untick away.
const openHeaderDrawer = async () => {
  fireEvent.click(screen.getByTitle("Filters"));
  await screen.findByText("Apply Filters");
};

it("navigates for an unticked default in the header drawer, and searches", async () => {
  renderPage();

  await openHeaderDrawer();
  fireEvent.click(await screen.findByLabelText("In Stock Only"));
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(push).toHaveBeenCalled());
  expect(String(push.mock.calls[0][0])).toContain("inStock=false");
  // The badge counted the untick before the fix, so a case that only checked the URL would have
  // passed on the old code for the page's drawer and failed silently here. The search is the fact
  // that proves the filters reached the page rather than only the address bar.
  await waitFor(() => expect(searched().length).toBeGreaterThan(0));
});

it("searches for a category chosen in the header drawer, so the URL cannot claim a filter the grid never applied", async () => {
  renderPage();

  await openHeaderDrawer();
  fireEvent.click(await screen.findByLabelText("Pottery"));
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(push).toHaveBeenCalled());
  expect(String(push.mock.calls[0][0])).toContain("categories=pottery");
  const issued = searched();
  expect(issued.length).toBeGreaterThan(0);
  expect(issued[issued.length - 1]).toContain("categories=pottery");
});

it("counts the untick in the header drawer's badge, the same number Apply acts on", async () => {
  renderPage();

  await openHeaderDrawer();
  // Nothing chosen yet: no badge.
  expect(screen.queryByText("1")).toBeNull();
  fireEvent.click(await screen.findByLabelText("In Stock Only"));

  // The badge and the predicate are one function now, so this number is the one Apply tests.
  await waitFor(() => expect(screen.getByText("1")).toBeTruthy());
});



it("keeps the standalone bar's own guard, which a page-mounted bar never exercises", async () => {
  // No `onSearch`: the bar answers for itself, against the filters it mounted with. It mounts with
  // its own defaults, so nothing differs at birth - Apply with nothing changed does nothing - and an
  // untick is a change, which `hasChosenFilter` would have discarded here too.
  render(React.createElement(AdvancedSearchBar, {}));

  fireEvent.click(screen.getByTitle("Filters"));
  await screen.findByText("Apply Filters");
  fireEvent.click(screen.getByText("Apply Filters"));
  await waitFor(() => expect(screen.queryByText("Apply Filters")).toBeNull());
  expect(push).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTitle("Filters"));
  fireEvent.click(await screen.findByLabelText("In Stock Only"));
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(push).toHaveBeenCalled());
  expect(String(push.mock.calls[0][0])).toContain("inStock=false");
});

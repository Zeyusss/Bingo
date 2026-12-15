/**
 * @jest-environment jsdom
 */
// The search page's filters used to live in component state while the address was written beside it,
// by whichever handlers remembered to write it. Three findings came out of that one cause, measured on
// the live stack: the header's Apply pushed a correct URL and issued no search, so the grid stayed
// unfiltered under an address that claimed the filter; arriving on a filtered address left both
// drawers showing their defaults; and the page drawer searched on every change, which made its Apply
// a URL push and nothing more.
//
// The address is the source of truth now. The page derives its filters from the URL and searches when
// the URL changes, both drawers open on the URL, and every writer - Apply, a chip's x, the sort
// select - only pushes. These cases pin the three findings and the chip, which is the second writer
// beside Apply that a fix covering only Apply would leave open.
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The router, one navigation later: a push changes the address and re-renders, which is what the real
// router does and what these cases need in order to observe the page reacting to it.
const listeners: Array<() => void> = [];
const push = jest.fn((url: string) => {
  const query = String(url).includes("?") ? String(url).split("?")[1] : "";
  (global as any).__searchParams = new URLSearchParams(query);
  listeners.forEach((listener) => listener());
});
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

const product = (id: string, title: string) => ({
  id,
  title,
  slug: title.toLowerCase(),
  sale_price: 100,
  regular_price: 100,
  images: [],
  Shop: { id: "shop-1", name: "Shop", avatar: "" },
  ratings: 0,
  stock: 3,
  category: "pottery",
  tags: [],
});

const page = (products: any[]) => ({
  data: {
    success: true,
    products,
    pagination: { currentPage: 1, totalPages: 1, totalResults: products.length, hasNext: false, hasPrev: false },
    filters: {},
  },
});

const facets = {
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

const ALL_SIX = [1, 2, 3, 4, 5, 6].map((n) => product(`p${n}`, `Item ${n}`));
const ONE_POT = [product("p1", "Pot")];

const searches = () =>
  get.mock.calls.map((call: any[]) => String(call[0])).filter((url: string) => url.includes("search-advanced"));

beforeEach(() => {
  jest.clearAllMocks();
  listeners.length = 0;
  (global as any).__searchParams = new URLSearchParams();
  window.history.replaceState({}, "", "/search");
  get.mockImplementation((url: string) => {
    if (url.includes("search-filters")) return Promise.resolve(facets);
    // The server is the second half of the acceptance: a filtered search returns one product, an
    // unfiltered one returns six. Without that the grid cannot be shown to drop.
    return Promise.resolve(page(url.includes("categories=pottery") ? ONE_POT : ALL_SIX));
  });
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

const openDrawer = async (which: "page" | "bar") => {
  if (which === "page") fireEvent.click(screen.getByText("Filters"));
  else fireEvent.click(screen.getByTitle("Filters"));
  await screen.findByText("Apply Filters");
};

it("searches on arrival with the filters the address carries", async () => {
  (global as any).__searchParams = new URLSearchParams("categories=pottery");
  window.history.replaceState({}, "", "/search?categories=pottery");
  renderPage();

  // One search, and it is the address's: the page used to search on arrival with whatever its own
  // state held, which on a fresh load happened to match - the divergence was the drawers, below.
  await waitFor(() => expect(searches().length).toBe(1));
  expect(searches()[0]).toContain("categories=pottery");
  await waitFor(() => expect(screen.getByText("Pot")).toBeTruthy());
  expect(screen.queryByText("Item 1")).toBeNull();
});

it("opens the page drawer on the address, with nothing counted as changed", async () => {
  (global as any).__searchParams = new URLSearchParams("categories=pottery");
  window.history.replaceState({}, "", "/search?categories=pottery");
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));

  await openDrawer("page");
  // The drawer shows the search behind it rather than the defaults it mounted with.
  await waitFor(() => expect((screen.getByLabelText("Pottery") as HTMLInputElement).checked).toBe(true));
  // And the badge is about what Apply would do, which is nothing: the address already says Pottery.
  expect(screen.queryByText("1")).toBeNull();
});

it("opens the bar's drawer on the address rather than on defaults", async () => {
  (global as any).__searchParams = new URLSearchParams("categories=pottery&inStock=false");
  window.history.replaceState({}, "", "/search?categories=pottery&inStock=false");
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));

  await openDrawer("bar");
  await waitFor(() => expect((screen.getByLabelText("Pottery") as HTMLInputElement).checked).toBe(true));
  // The untick too: this drawer used to open with "In stock only" checked while the page behind it
  // was filtered, which is the contents being wrong rather than the badge.
  expect((screen.getByLabelText("In Stock Only") as HTMLInputElement).checked).toBe(false);
  expect(screen.queryByText("1")).toBeNull();
});

it("searches once for an Apply from the bar's drawer, and the grid drops", async () => {
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));
  expect(screen.getByText("Item 1")).toBeTruthy();
  const before = searches().length;

  await openDrawer("bar");
  fireEvent.click(await screen.findByLabelText("Pottery"));
  fireEvent.click(screen.getByLabelText("In Stock Only"));
  fireEvent.click(screen.getByText("Apply Filters"));

  // The URL is pushed once, and the push is what searches: exactly one new request, carrying both
  // filters. The header's Apply used to push this same URL and issue nothing at all.
  await waitFor(() => expect(searches().length).toBe(before + 1));
  expect(searches()[searches().length - 1]).toContain("categories=pottery");
  expect(searches()[searches().length - 1]).toContain("inStock=false");
  await waitFor(() => expect(screen.getByText("Pot")).toBeTruthy());
  expect(screen.queryByText("Item 1")).toBeNull();
});

it("searches once for the page drawer's Apply, which is no longer a URL push on its own", async () => {
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));
  const before = searches().length;

  await openDrawer("page");
  // The price fields are labelled by text beside them rather than by htmlFor, so the placeholder the
  // facet range supplies is what identifies this one.
  fireEvent.change(screen.getByPlaceholderText("1000"), { target: { value: "50" } });
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(searches().length).toBe(before + 1));
  expect(searches()[searches().length - 1]).toContain("maxPrice=50");
});

it("searches again when a chip's x takes a filter back, because the chip writes the address too", async () => {
  (global as any).__searchParams = new URLSearchParams("categories=pottery");
  window.history.replaceState({}, "", "/search?categories=pottery");
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));

  const chip = screen.getByText(/Category: pottery/).parentElement as HTMLElement;
  fireEvent.click(chip.querySelector("button") as HTMLElement);

  // The chip is a second writer beside Apply: covering only Apply left the grid unfiltered under an
  // address that still carried the category.
  await waitFor(() => expect(searches().length).toBe(2));
  expect(searches()[1]).not.toContain("categories=pottery");
  await waitFor(() => expect(screen.getByText("Item 1")).toBeTruthy());
  expect(screen.queryByText(/Category: pottery/)).toBeNull();
});

// Three writers that had no case, found by breaking each at its own site and watching 53 of 53 stay
// green: the sort select, the pager, and Clear All. The chip got a case because a live drive happened
// to use it, which is not a method. Each of these is driven through its own control and asserted on
// both halves - the address moved, and the grid followed it.

it("searches with the sort the select chose, on top of the filters the address carries", async () => {
  (global as any).__searchParams = new URLSearchParams("categories=pottery");
  window.history.replaceState({}, "", "/search?categories=pottery");
  get.mockImplementation((url: string) => {
    if (url.includes("search-filters")) return Promise.resolve(facets);
    if (url.includes("sortBy=price_low")) return Promise.resolve(page([product("p9", "Cheapest Pot")]));
    return Promise.resolve(page(ONE_POT));
  });
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));

  fireEvent.change(screen.getByDisplayValue("Most Relevant"), { target: { value: "price_low" } });

  // The select is a writer like the chips: it pushes, and the push is what searches. A select that
  // changed the page's own state and stopped there left the address saying relevance.
  await waitFor(() => expect(searches().length).toBe(2));
  expect(searches()[1]).toContain("sortBy=price_low");
  // And the category it was searching stays on the address rather than being replaced by the sort.
  expect(searches()[1]).toContain("categories=pottery");
  await waitFor(() => expect(screen.getByText("Cheapest Pot")).toBeTruthy());
});

it("keeps the filters when the pager moves to page two", async () => {
  (global as any).__searchParams = new URLSearchParams("categories=pottery");
  window.history.replaceState({}, "", "/search?categories=pottery");
  get.mockImplementation((url: string) => {
    if (url.includes("search-filters")) return Promise.resolve(facets);
    const second = url.includes("page=2");
    return Promise.resolve({
      data: {
        success: true,
        products: [product(second ? "p2" : "p1", second ? "Second page pot" : "Pot")],
        pagination: {
          currentPage: second ? 2 : 1,
          totalPages: 2,
          totalResults: 2,
          hasNext: !second,
          hasPrev: second,
        },
        filters: {},
      },
    });
  });
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));

  fireEvent.click(screen.getByRole("button", { name: "2" }));

  // Page two of a filtered search is still that search: a pager that rebuilt the address from nothing
  // put the buyer on page two of everything, which is the same defect as a chip that only changed the
  // page's state.
  await waitFor(() => expect(searches().length).toBe(2));
  expect(searches()[1]).toContain("page=2");
  expect(searches()[1]).toContain("categories=pottery");
  await waitFor(() => expect(screen.getByText("Second page pot")).toBeTruthy());
});

it("clears the address from a filtered empty result, and the grid comes back", async () => {
  (global as any).__searchParams = new URLSearchParams("categories=pottery&brand=nobody");
  window.history.replaceState({}, "", "/search?categories=pottery&brand=nobody");
  get.mockImplementation((url: string) => {
    if (url.includes("search-filters")) return Promise.resolve(facets);
    return Promise.resolve(page(url.includes("brand=nobody") ? [] : ALL_SIX));
  });
  renderPage();
  await waitFor(() => expect(searches().length).toBe(1));
  await waitFor(() => expect(screen.getByText("No products found")).toBeTruthy());

  fireEvent.click(screen.getByText("Clear All Filters"));

  // The only way back from an empty filtered result. It pushed /search and cleared the page's own
  // state; the state is the address now, so the push is the whole of it.
  await waitFor(() => expect(searches().length).toBe(2));
  expect(searches()[1]).not.toContain("categories=pottery");
  expect(searches()[1]).not.toContain("brand=nobody");
  await waitFor(() => expect(screen.getByText("Item 1")).toBeTruthy());
});

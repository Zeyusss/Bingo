/**
 * @jest-environment jsdom
 */
// Row: the products page dropped `?inStock=false` entirely while the search page read it, so a link
// that narrowed one page silently did nothing on the other. The search page has shown a chip and sent
// the parameter since #2701; this page rendered no chip and its request carried no `inStock` at all.
//
// One case, both pages, one query string. A case per page would pass while they disagreed about what
// the address means, which is the defect this file is about: the point is that the same string
// produces the same chip and the same request parameter on both.
//
// The fixture carries one out-of-stock product beside the in-stock ones on purpose. All nine seeded
// products are in stock, so against the real catalogue a case that only rendered the chip would prove
// the chip renders and nothing about the list. Here the list itself moves: ten rows with the filter
// off, nine when the chip is taken back, and the out-of-stock row is the one that goes.
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The pages write their filters into the address from an effect; a write has to land somewhere, so
// this is the router's own behaviour, one navigation later.
const listeners: Array<() => void> = [];
const replace = jest.fn((url: string) => {
  const query = String(url).includes("?") ? String(url).split("?")[1] : "";
  (global as any).__searchParams = new URLSearchParams(query);
  listeners.forEach((listener) => listener());
});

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
  useRouter: () => ({ push: replace, replace, back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => (global as any).__searchParams ?? new URLSearchParams(),
  usePathname: () => "/products",
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children }: any) => <a>{children}</a>,
}));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/cards/product-card", () => ({
  __esModule: true,
  default: ({ product }: any) => <div data-testid="product-row">{product.title}</div>,
}));
jest.mock("apps/user-ui/src/shared/components/animations/ProductListAnimator", () => ({
  __esModule: true,
  default: ({ children }: any) => <div>{children}</div>,
}));
jest.mock("apps/user-ui/src/shared/components/homepage/Footer", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("apps/user-ui/src/shared/components/filters/FilterSidebar", () => ({
  __esModule: true,
  default: () => null,
}));

// The catalogue: nine in stock, as the seed has it, plus the one product that makes the filter
// visible. `stock` is what the endpoint reads, so a row at zero is out of stock.
const OUT_OF_STOCK = { id: "p-out", title: "Out of stock lamp", stock: 0 };
const IN_STOCK = Array.from({ length: 9 }, (_, i) => ({
  id: `p-${i + 1}`,
  title: `In-stock product ${i + 1}`,
  stock: 3,
}));
const CATALOGUE = [...IN_STOCK, OUT_OF_STOCK];

const get = jest.fn(async (url: string) => {
  const at = String(url);
  // The ceiling the slider starts on, so the price range never counts as a filter and the badge on
  // the Filters button is about the stock filter alone.
  if (at.includes("price-ceiling")) return { data: { max: 10000 } };
  if (at.includes("colors-with-count")) return { data: { colors: [] } };
  if (at.includes("get-categories")) return { data: { categories: [] } };
  if (at.includes("search-advanced")) {
    return {
      data: {
        products: [],
        pagination: { total: 0, page: 1, limit: 20, totalPages: 0 },
        filters: { categories: [], brands: [], tags: [], sortOptions: [] },
      },
    };
  }
  if (at.includes("get-filtered-products")) {
    const params = new URLSearchParams(at.split("?")[1] ?? "");
    // The endpoint's reading, the same one `searchAdvanced` has: only "true" narrows, so a false
    // value is every product and an omitted one is the in-stock set.
    const rows = params.get("inStock") === "true" ? CATALOGUE.filter((p) => p.stock > 0) : CATALOGUE;
    return {
      data: {
        products: rows,
        pagination: { total: rows.length, page: 1, limit: 12, totalPages: 1 },
      },
    };
  }
  return { data: {} };
});
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...(args as [string])), post: jest.fn() },
}));

import SearchPage from "../../apps/user-ui/src/app/(routes)/search/page";
import ProductsPage from "../../apps/user-ui/src/app/(routes)/products/page";

const renderPage = (Page: React.ComponentType) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(Address, { children: () => React.createElement(Page) }),
    ),
  );
};

const requestsTo = (endpoint: string) =>
  get.mock.calls.map((call) => String(call[0])).filter((url) => url.includes(endpoint));

beforeEach(() => {
  jest.clearAllMocks();
  listeners.length = 0;
  (global as any).__searchParams = new URLSearchParams();
});
afterEach(cleanup);

// The default, which the case above cannot hold: it starts from the address that turns the filter
// off and drives the chip back on. A bare /products asks for in stock only - an omitted parameter
// reading as "no filter" would make ?inStock=false and the default the same request, which is the
// shape this row is about. Mutate the line that DECIDES the default - `setInStockOnly(inStockParam !==
// "false")` in the mount effect, and the request's own `inStockParam !== "false"` - because flipping
// the `useState(true)` initial value reds nothing: the effect overwrites it before the first render
// the case can see, so a mutation there looks like a mutation and proves nothing.
it("asks for in stock only on a bare /products, where the address says nothing about stock", async () => {
  get.mockClear();
  renderPage(ProductsPage);

  await waitFor(() => expect(requestsTo("get-filtered-products").length).toBeGreaterThan(0));
  const filtered = requestsTo("get-filtered-products");
  expect(filtered[filtered.length - 1]).toContain("inStock=true");

  // And nothing claims a filter is on: in stock only is the default, not something the buyer set.
  expect(screen.queryByText(/In stock only: off/)).toBeNull();
  await waitFor(() => expect(screen.getAllByTestId("product-row")).toHaveLength(9));
});

it("lands ?inStock=false on both pages as the same chip and the same request parameter", async () => {
  // The same string for both pages, read off the address rather than clicked into: a link or a
  // reload is how this filter arrives, and it is what the products page used to ignore.
  (global as any).__searchParams = new URLSearchParams("inStock=false");

  // --- the search page, which has read it since #2701
  const search = renderPage(SearchPage);
  await waitFor(() => expect(screen.getByText(/In stock only: off/)).toBeTruthy());
  const searchButton = screen.getByTestId("page-filters-button");
  expect(within(searchButton).getByText("Active")).toBeTruthy();
  const searched = requestsTo("search-advanced");
  expect(searched.length).toBeGreaterThan(0);
  expect(searched[searched.length - 1]).toContain("inStock=false");
  search.unmount();

  // --- the products page, on the same query string
  get.mockClear();
  renderPage(ProductsPage);

  // The same words in the same chip. This is the assertion that would have caught the row: at master
  // this page rendered nothing here at all.
  await waitFor(() => expect(screen.getByText(/In stock only: off/)).toBeTruthy());

  // The Filters button says a filter is on. The search page's pill says it with the word "Active";
  // this page's shared button says it with its count badge, which is the same fact in the vocabulary
  // every listing page here uses.
  const productsButton = screen.getByTestId("page-filters-button");
  expect(within(productsButton).getByText("1")).toBeTruthy();

  // The same parameter on the request, which is the half that made the chip decorative: dropping it
  // is the whole defect.
  await waitFor(() => expect(requestsTo("get-filtered-products").length).toBeGreaterThan(0));
  const filtered = requestsTo("get-filtered-products");
  expect(filtered[filtered.length - 1]).toContain("inStock=false");

  // And the list the request returned, with the out-of-stock row on it: the fixture is what makes
  // this more than a chip rendering.
  await waitFor(() => expect(screen.getAllByTestId("product-row")).toHaveLength(10));
  expect(screen.getByText("Out of stock lamp")).toBeTruthy();

  // Taking the chip back narrows the list: the request flips to true and the out-of-stock row goes.
  fireEvent.click(screen.getByText("×"));
  await waitFor(() => {
    const after = requestsTo("get-filtered-products");
    expect(after[after.length - 1]).toContain("inStock=true");
  });
  await waitFor(() => expect(screen.queryByText("Out of stock lamp")).toBeNull());
  expect(screen.getAllByTestId("product-row")).toHaveLength(9);
  // The chip goes with it, and so does the badge: the filter is off, and a chip or a count for a
  // filter that is no longer applied is the same wrong answer in the other direction.
  expect(screen.queryByText(/In stock only: off/)).toBeNull();
  await waitFor(() => expect(within(screen.getByTestId("page-filters-button")).queryByText("1")).toBeNull());
});

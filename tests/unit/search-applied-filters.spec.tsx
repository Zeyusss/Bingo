/**
 * @jest-environment jsdom
 */
// The page door had three spellings of "is a filter set": the "Active" pill on the Filters button, the
// row of removable chips beneath it, and the drawer's badge. The pill's counted no boolean at all
// (`v !== true` skipped the untick), and the chips row's skipped `false` on truthiness - so unticking
// "in stock only" left the button showing nothing active and the row rendering nothing, while the
// drawer that produced it said 1.
//
// Two questions, two functions, and this file holds both apart on one screen:
// `countFiltersApplied` is what the search on screen carries (pill and chips), and
// `countFiltersDiffering` is what Apply would act on (the drawer's badge). They coincide today only
// because nothing hydrates the filters from the URL.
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

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).__searchParams = new URLSearchParams();
  get.mockResolvedValue(facets);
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

// The page's own Filters button - the text one. The header bar's funnel carries the same accessible
// name, which is what made a reviewer drive the wrong drawer three times.
const openPageDrawer = async () => {
  fireEvent.click(screen.getByText("Filters"));
  await screen.findByText("Apply Filters");
};

it("counts an unticked in-stock as applied, in the pill, the chips row and the badge", async () => {
  renderPage();
  expect(screen.queryByText("Active")).toBeNull();

  await openPageDrawer();
  fireEvent.click(await screen.findByLabelText("In Stock Only"));
  // The drawer's badge, which is about changes: the untick is one.
  await waitFor(() => expect(screen.getByText("1")).toBeTruthy());
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(push).toHaveBeenCalled());
  // The pill, which is about what the search carries.
  await waitFor(() => expect(screen.getByText("Active")).toBeTruthy());
  // And the chip, which the row never had: the only way this filter appears on it.
  expect(screen.getByText(/In stock only: off/)).toBeTruthy();
});

it("shows the untick on arrival at ?inStock=false, with nothing else in the address", async () => {
  // The reported path, and the one neither case above takes: the buyer never touched the drawer. A
  // link or a reload lands them on a search that is already narrowed, and the question is whether
  // the page says so. Everything here is read off the address, so nothing has to be clicked first.
  (global as any).__searchParams = new URLSearchParams("inStock=false");
  renderPage();

  await waitFor(() => expect(screen.getByText("Active")).toBeTruthy());
  expect(screen.getByText(/In stock only: off/)).toBeTruthy();

  // The chip is the whole row: nothing else is set, and a chip for a filter the address does not
  // carry would be a second wrong answer in the other direction.
  const chips = document.querySelectorAll("span.inline-flex");
  expect(chips.length).toBe(1);

  // And the filter reached the request, which is why the list on screen is short: the chip explains
  // it rather than being the only trace of it.
  const searched = get.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => url.includes("search-advanced"));
  expect(searched.length).toBeGreaterThan(0);
  expect(searched[searched.length - 1]).toContain("inStock=false");
});

it("takes the untick back from its chip, and the pill goes with it", async () => {
  renderPage();

  await openPageDrawer();
  fireEvent.click(await screen.findByLabelText("In Stock Only"));
  fireEvent.click(screen.getByText("Apply Filters"));
  await waitFor(() => expect(screen.getByText(/In stock only: off/)).toBeTruthy());

  const chip = screen.getByText(/In stock only: off/).parentElement as HTMLElement;
  fireEvent.click(chip.querySelector("button") as HTMLElement);

  await waitFor(() => expect(screen.queryByText(/In stock only: off/)).toBeNull());
  expect(screen.queryByText("Active")).toBeNull();
});

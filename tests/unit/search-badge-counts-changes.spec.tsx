/**
 * @jest-environment jsdom
 */
// The drawer's badge answers "how many changes would Apply act on", and until this case nothing held
// it to a count. A function returning 1 whenever anything differed is what a boolean dressed as a
// count looks like: every case in search-applied-filters.spec.tsx would still pass, because they all
// change one filter. So this case changes three and reads the badge, then presses Apply and checks the
// address carries all three - the count and the action are one fact, and a badge that says 1 while
// Apply moves three is the same defect as a badge that says nothing.
//
// It is not a render case in the sense of measuring a screen: jsdom lays nothing out. What it holds is
// the number the badge prints and the URL the button pushes.
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listeners: Array<() => void> = [];
const push = jest.fn((url: string) => {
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

it("counts three changes in the badge, and Apply acts on all three", async () => {
  renderPage();
  fireEvent.click(screen.getByText("Filters"));
  await screen.findByText("Apply Filters");

  fireEvent.click(await screen.findByLabelText("Pottery"));
  fireEvent.click(screen.getByLabelText("In Stock Only"));
  fireEvent.change(screen.getByLabelText("Min Price"), { target: { value: "25" } });

  // The count itself: 1 is what a "did anything change" boolean reads here.
  await waitFor(() => expect(screen.getByText("3")).toBeTruthy());

  fireEvent.click(screen.getByText("Apply Filters"));
  await waitFor(() => expect(push).toHaveBeenCalled());
  const url = String(push.mock.calls[push.mock.calls.length - 1][0]);
  expect(url).toContain("categories=pottery");
  expect(url).toContain("inStock=false");
  expect(url).toContain("minPrice=25");
});

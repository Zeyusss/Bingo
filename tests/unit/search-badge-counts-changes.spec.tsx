/**
 * @jest-environment jsdom
 */
// The drawer's badge answers "how many changes would Apply act on", and until this case nothing held
// it to a count. A function returning 1 whenever anything differed is what a boolean dressed as a
// count looks like: every case in search-applied-filters.spec.tsx would still pass, because they all
// change one filter. So this case changes four and reads the badge, then presses Apply and checks the
// address carries all four - the count and the action are one fact, and a badge that says 1 while
// Apply moves four is the same defect as a badge that says nothing.
//
// Four rather than three because `countFiltersDiffering` compares in three shapes - a plain string, a
// boolean, and a list compared by its contents - and the list branch had no witness anywhere: `tags`
// is the only array key, and every badge case so far left it empty. The tag is the fourth.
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
      tags: [{ name: "Ceramic", value: "ceramic", count: 3 }],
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

it("counts four changes in the badge, and Apply acts on all four", async () => {
  renderPage();
  fireEvent.click(screen.getByText("Filters"));
  await screen.findByText("Apply Filters");

  fireEvent.click(await screen.findByLabelText("Pottery"));
  fireEvent.click(screen.getByLabelText("In Stock Only"));
  fireEvent.change(screen.getByLabelText("Min Price"), { target: { value: "25" } });
  // Tags arrive collapsed, and a tag is the only key that reaches the list branch.
  fireEvent.click(screen.getByRole("button", { name: "Tags" }));
  fireEvent.click(await screen.findByLabelText(/Ceramic/));

  // The count itself: 1 is what a "did anything change" boolean reads here. Read from the span beside
  // the sheet's own heading rather than by text, because the facets print counts of their own - a bare
  // query for the number would be right today by luck and wrong the first time a facet reads the same.
  const badge = document.querySelector("#search-filters-title")?.parentElement?.querySelector("span");
  await waitFor(() => expect(badge?.textContent?.trim()).toBe("4"));

  fireEvent.click(screen.getByText("Apply Filters"));
  await waitFor(() => expect(push).toHaveBeenCalled());
  const url = String(push.mock.calls[push.mock.calls.length - 1][0]);
  expect(url).toContain("categories=pottery");
  expect(url).toContain("inStock=false");
  expect(url).toContain("minPrice=25");
  expect(url).toContain("tags=Ceramic");
});

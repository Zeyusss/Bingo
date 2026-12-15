/**
 * @jest-environment jsdom
 */
// The header search bar is the third door into /search: its Apply hands the filters to
// `Header.handleSearch`, which built its own URL. That loop tested truthiness, so `inStock: false` was
// skipped and an empty `tags` array became `tags=` - the header's Apply produced a URL claiming a
// filter the grid never applied. A URL that lies is worse than a button that does nothing, because the
// buyer can copy and share it.
//
// There is one URL builder now. This case compares the header's URL with what `appendSearchFilters`
// produces for the same filters rather than spelling the expected string out: a spelled-out URL passes
// when both are wrong in the same way, and the point is that the two doors cannot diverge.
import React from "react";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";

const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

const get = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), post: jest.fn() },
}));

// The header's neighbours, stubbed to nothing: this case is about the URL its search handler builds.
jest.mock("../../apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: null }) }));
jest.mock("../../apps/user-ui/src/store", () => ({
  __esModule: true,
  useStore: (selector: any) => selector({ wishlist: [], cart: [], compare: [] }),
}));
jest.mock("../../apps/user-ui/src/shared/components/homepage/TopBar", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/widgets/CategoryBar", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/widgets/SidebarMobile", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/widgets/MobileBottomNav", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/notifications/NotificationDropdown", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/shared/components/profile/UserProfileDropdown", () => ({ __esModule: true, default: () => null }));
jest.mock("../../apps/user-ui/src/styles/root.css", () => ({}));

import Header from "../../apps/user-ui/src/shared/widgets/Header";
import { appendSearchFilters } from "../../apps/user-ui/src/utils/search-params";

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
  get.mockResolvedValue(facets);
});

afterEach(cleanup);

it("builds the same URL appendSearchFilters builds, for a category and an unticked default", async () => {
  render(React.createElement(Header));

  // The bar's own funnel, which is the drawer whose Apply went through this handler.
  fireEvent.click(screen.getByTitle("Filters"));
  await screen.findByText("Apply Filters");
  fireEvent.click(await screen.findByLabelText("Pottery"));
  fireEvent.click(screen.getByLabelText("In Stock Only"));
  fireEvent.click(screen.getByText("Apply Filters"));

  await waitFor(() => expect(push).toHaveBeenCalled());

  // The filters the drawer was holding: the bar's defaults with those two edits. Compared against the
  // shared builder rather than against a spelled-out URL, so a change that makes both wrong in the same
  // way still reds here if the header ever goes back to building its own.
  const expected = new URLSearchParams();
  appendSearchFilters(expected, {
    categories: "pottery",
    brand: "",
    minPrice: "",
    maxPrice: "",
    tags: [],
    inStock: false,
    sortBy: "relevance",
  });

  expect(String(push.mock.calls[0][0])).toBe(`/search?${expected.toString()}`);
  // The two facts the old loop got wrong, named so a failure says which one came back.
  const url = String(push.mock.calls[0][0]);
  expect(url).toContain("inStock=false");
  expect(url).not.toContain("tags=");
});

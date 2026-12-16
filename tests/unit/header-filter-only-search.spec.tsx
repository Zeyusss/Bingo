/**
 * @jest-environment jsdom
 */
// The header is where a buyer met the filter-only search defect: the search bar it renders was
// fixed and proven at the component, and nothing rendered the header, so the path the buyer
// actually took was untested. This drives that path - open the header's filter modal, choose a
// category, press Apply - and asserts on the URL it navigates to, not on a mock having been called.
//
// It also pins the second half of the same guard: a filter-only apply must not be recorded as a
// recent search. The list rendered a blank row for the empty string, and that row was a live
// control that re-applied the previous filters.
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

// The header imports its stylesheet, which jest cannot parse and this case does not need.
jest.mock("../../apps/user-ui/src/styles/root.css", () => ({}));

// The header's own furniture: none of it is what this case is about, and rendering it would pull
// in cart, auth and notification wiring that has nothing to do with the search path.
jest.mock("apps/user-ui/src/hooks/useUser", () => ({ __esModule: true, default: () => ({ user: null }) }));
jest.mock("apps/user-ui/src/shared/components/homepage/TopBar", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/widgets/CategoryBar", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/widgets/SidebarMobile", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/widgets/MobileBottomNav", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/notifications/NotificationDropdown", () => ({ __esModule: true, default: () => null }));
jest.mock("apps/user-ui/src/shared/components/profile/UserProfileDropdown", () => ({ __esModule: true, default: () => null }));

import Header from "../../apps/user-ui/src/shared/widgets/Header";

const reply = {
  data: {
    success: true,
    products: [],
    categories: [],
    filters: {
      categories: [{ name: "Home Decor", value: "home-decor", count: 4 }],
      brands: [],
      priceRange: { min: 80, max: 80, average: 80 },
      tags: [],
      sortOptions: [{ value: "relevance", label: "Relevance" }],
    },
  },
};

beforeEach(() => {
  mockGet.mockResolvedValue(reply);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  mockPush.mockReset();
  mockGet.mockReset();
});

it("reaches /search with the filter and without q when the header applies a filter alone", async () => {
  render(<Header />);

  fireEvent.click(screen.getByTitle("Filters"));
  await waitFor(() => expect(screen.getByText("Home Decor")).toBeTruthy());
  fireEvent.click(screen.getByText("Home Decor"));
  fireEvent.click(screen.getByText("Apply Filters"));

  expect(mockPush).toHaveBeenCalledTimes(1);
  const url = String(mockPush.mock.calls[0][0]);
  expect(url.startsWith("/search?")).toBe(true);
  expect(url).toContain("categories=home-decor");
  expect(url).not.toContain("q=");
});

it("does not record a filter-only apply as a recent search", async () => {
  render(<Header />);

  fireEvent.click(screen.getByTitle("Filters"));
  await waitFor(() => expect(screen.getByText("Home Decor")).toBeTruthy());
  fireEvent.click(screen.getByText("Home Decor"));
  fireEvent.click(screen.getByText("Apply Filters"));

  // The list renders from localStorage on mount and from state on change; either way the empty
  // string must not be in it. (There was a heading assertion here; it could not fail - the apply
  // closes the suggestion panel, so the heading is absent whatever was stored. The render claim
  // is the next case, where the panel is open on purpose.)
  const stored = window.localStorage.getItem("recentSearches");
  expect(stored === null ? [] : JSON.parse(stored)).not.toContain("");
});

it("renders no blank row for a recent search already stored as empty", async () => {
  // Somebody's browser already has the entry the old write created. The panel is opened on
  // purpose so the heading is real: a closed panel would make any absence assertion pass.
  window.localStorage.setItem("recentSearches", JSON.stringify(["vase", ""]));
  render(<Header />);
  fireEvent.focus(screen.getByPlaceholderText(/search for products/i));

  const heading = await screen.findByText("Recent Searches");
  // The labels, not the buttons: each row is a button with a nested remove button, so counting
  // buttons counts two per entry and would call a single row "two".
  const labels = heading.parentElement!.querySelectorAll('[data-testid="recent-search-label"]');
  expect(labels.length).toBe(1);
  expect(labels[0].textContent).toBe("vase");
});

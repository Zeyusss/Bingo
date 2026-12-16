/**
 * @jest-environment jsdom
 */
// Does the Filters control on the search page open the sheet?
//
// A UI reviewer measured this four ways in a browser - the wiring reads correctly, the page is
// hydrated, a sibling button in the same parent fires and re-renders, and it still did nothing in a
// build with its env complete. The page has no component test at all, which is how it got that far:
// nothing imported search/page, nothing imported the filter sheet, and nothing asserted the sheet's
// own "Apply Filters" text.
//
// This case exists to say which world we are in, not to fix anything. A pass means the reviewer's
// harness was the difference and the row closes as a harness artifact; a failure confirms the row and
// leaves this case as its regression guard.
//
// The control is located by its visible text rather than by role and name: two elements on that page
// answer to the accessible name "Filters" (the header search bar's icon button and this one), and only
// this one has the visible span.
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => new URLSearchParams("q=ceramic"),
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
      filters: {
        categories: [{ name: "Pottery", value: "pottery", count: 3 }],
        brands: [],
        priceRange: { min: 0, max: 1000, average: 50 },
        tags: [],
        sortOptions: [{ name: "Relevance", value: "relevance" }],
      },
    },
  });
});

it("opens the filter sheet when the Filters control is pressed", async () => {
  render(<SearchPage />);
  await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toBeTruthy());

  // The visible label, not the accessible name: the search bar's icon button also answers to it.
  const label = screen.getByText(/^Filters$/, { selector: "span" });
  const control = label.closest("button") as HTMLButtonElement;
  expect(control).toBeTruthy();

  // It has to be absent first, or the assertion below would pass on a sheet that was always mounted.
  expect(screen.queryByText(/Apply Filters/i)).toBeNull();

  fireEvent.click(control);

  // The sheet's own commit button: nothing else on the page says this.
  const applied = await screen.findByText(/Apply Filters/i);
  expect(applied).toBeTruthy();
});

it("returns focus to the Filters control when the sheet was opened with nothing focused", async () => {
  render(<SearchPage />);
  await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toBeTruthy());
  const label = screen.getByText(/^Filters$/, { selector: "span" });
  const control = label.closest("button") as HTMLButtonElement;
  // No focus() call and no pointer: this is the programmatic click a harness makes, and a touch tap
  // on a platform that does not focus a button. Nothing holds focus when the sheet opens.
  fireEvent.click(control);
  await screen.findByRole("dialog");
  expect(document.activeElement).not.toBe(control);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(control);
});

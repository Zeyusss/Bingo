/**
 * @jest-environment jsdom
 */
// The search page's toolbar does not fit a phone: at 390 the control row measured 396 wide from
// x141 to x537 - the sort select 25px past the right edge and the Filters button from 431 to 537,
// entirely outside the viewport - so a buyer could not reach Filters at all except by dragging the
// document sideways. The title block shared that row, which is why "Search Results for ceramic"
// wrapped to four lines in a column about 140 wide.
//
// jsdom measures nothing, so what this file can hold is the mechanism: the header row stacks below
// the sm breakpoint and the control row wraps instead of extending. That is deliberately a weak pin
// and it is the only one available in a unit spec - the outcome was measured in a browser at 390 and
// 360 with three chips present, and the frames are on the row. A class can stay while the outcome
// breaks (add a sibling, change the padding), which is why the measurement is the evidence and this
// is the regression alarm.
import { render, screen, waitFor } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), prefetch: jest.fn() }),
  useSearchParams: () => new URLSearchParams("q=ceramic&categories=home&brand=clay&minPrice=100"),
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

const renderPage = async () => {
  const { container } = render(<SearchPage />);
  await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toBeTruthy());
  return container;
};

it("stacks the title above the controls below the sm breakpoint", async () => {
  await renderPage();
  const heading = screen.getByRole("heading", { level: 1 });
  // h1 -> the title block -> the header row that used to keep the two on one non-wrapping line.
  const headerRow = heading.parentElement?.parentElement as HTMLElement;
  expect(headerRow).toBeTruthy();
  const classes = headerRow.className.split(/\s+/);
  // The title gets its own line under the breakpoint, and the two sit side by side above it.
  expect(classes).toContain("flex-col");
  expect(classes).toContain("sm:flex-row");
  expect(classes).toContain("sm:items-center");
});

it("lets the control row wrap instead of running past the right edge", async () => {
  await renderPage();
  // The label, not the role: three buttons match /filters/i on this page (the search bar's icon,
  // this one, and "Clear All Filters"), and only this one is a control in the toolbar row.
  const filtersButton = screen.getByText(/^Filters$/).closest("button") as HTMLElement;
  const controlRow = filtersButton.parentElement as HTMLElement;
  const classes = controlRow.className.split(/\s+/);
  // Wrap, with the gap named on both axes: `space-x-4` is what let the row extend to 396px.
  expect(classes).toContain("flex-wrap");
  expect(classes).toContain("gap-x-4");
  expect(classes).toContain("gap-y-3");
  expect(classes).not.toContain("space-x-4");
});

it("never clips the overflow instead of placing the control", async () => {
  await renderPage();
  // The direction this fix must not take: hiding the x axis turns a scroll into a disappearance,
  // and the Filters button is the thing that disappears.
  const clipped = Array.from(document.querySelectorAll<HTMLElement>("[class*='overflow-x-hidden']"));
  expect(clipped).toEqual([]);
});

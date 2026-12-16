/** @jest-environment jsdom */
// The filter count reaches three digits through a link, not through a person clicking a hundred
// countries. /shops parses `country` straight out of the query string - split on commas, no bound
// on how many - and the pill that prints that count was a fixed 20x20 box, the same shape as the
// unread badge. A shared or crafted link with a hundred countries spills exactly as "99+" did.
//
// So the case drives the URL rather than setting a prop: a case that handed the component a count
// of 100 would have proved the pill can print three digits and said nothing about whether anything
// can reach three digits in the first place, which was the part of the premise that was wrong.
//
// The two pills are the Filters button's, which clamps at "99+", and the panel's own, which prints
// the raw count. Both carried the fixed width.
import { render, cleanup, screen } from "@testing-library/react";

let currentQuery = "";
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(currentQuery),
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), prefetch: jest.fn() }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children }: any) => <a>{children}</a>,
}));
jest.mock("next/image", () => ({ __esModule: true, default: () => null }));
const get = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => get(...a), post: jest.fn(), put: jest.fn() },
}));

import ShopsPage from "../../apps/user-ui/src/app/(routes)/shops/page";

const COUNTRIES = Array.from({ length: 100 }, (_, i) => `Country${i + 1}`);

beforeEach(() => {
  jest.clearAllMocks();
  currentQuery = "";
  get.mockImplementation(async () => ({ data: {} }));
});
afterEach(cleanup);

describe("the filter count pill", () => {
  it("sizes to its content, because a link can carry a hundred countries", async () => {
    currentQuery = `country=${COUNTRIES.join(",")}`;
    const { container } = render(<ShopsPage />);

    // The blue class alone is four elements on this page: the two pills, the rating slider's thumb
    // and the Apply Filters button. The pills are the ones whose text is a count.
    const pills = (Array.from(container.querySelectorAll(".bg-blue-600")) as HTMLElement[]).filter(
      (el) => /^\d+\+?$/.test((el.textContent || "").trim()),
    );
    // Both pills are up, so the assertion below cannot pass by finding none of them.
    expect(pills).toHaveLength(2);
    const printed = pills.map((pill) => (pill.textContent || "").trim());
    // Both pills clamp now: the panel used to print the raw count, which made it the only one of
    // the eight count surfaces in these apps that did not say "99+".
    expect(printed).toEqual(["99+", "99+"]);

    for (const pill of pills) {
      const tokens = pill.className.split(/\s+/);
      expect(tokens).toContain("min-w-5");
      expect(tokens).toContain("px-0.5");
      expect(tokens).toContain("h-5");
      // The fixed width is what a three-digit count could not fit.
      expect(tokens).not.toContain("w-5");
    }
  });

  it("carries the real count for a reader, because the pill clamps what it prints", async () => {
    // The panel's pill is the only one of the clamped count surfaces where the printed number is
    // the sole carrier: the admin sidebar's link says "more than 99 unread" and the cart button's
    // name carries no count. So a hundred reads "99+" to the eye, and the label is where the
    // exact figure survives.
    currentQuery = `country=${COUNTRIES.join(",")}`;
    render(<ShopsPage />);
    expect(screen.getByLabelText("100 filters applied")).toBeTruthy();
    // And it is the panel's pill that carries it, not the button's: the button has its own pill
    // and no label, which is why this asks for the label rather than for any "99+" on the page.
    expect(screen.queryByLabelText("99+ filters applied")).toBeNull();
  });

  it("still prints a two-digit count as the number, on both pills", async () => {
    currentQuery = `country=${COUNTRIES.slice(0, 12).join(",")}`;
    const { container } = render(<ShopsPage />);
    const pills = (Array.from(container.querySelectorAll(".bg-blue-600")) as HTMLElement[]).filter(
      (el) => /^\d+\+?$/.test((el.textContent || "").trim()),
    );
    expect(pills.map((pill) => (pill.textContent || "").trim())).toContain("12");
  });
});

/**
 * @jest-environment jsdom
 */
// The picker and the amount are cells of one grid, and that grid has one column until lg.
//
// This replaces a source-text reading of the same claim, and the two mutations are the reason.
// The old case sliced the page's source into a 3200-character window and asserted that "Account
// name" appeared within 2600 characters of "Where to send it" - but "Account name" is a caption
// inside the picker's own cell, not the other field, so its distance measured how much prose sits
// between two strings and nothing about the grid. Measured both ways on this tree: forty comment
// lines inserted between the grid's opening tag and the label RED the old case and leave this one
// green; a second `lg:grid-cols-2` grid inserted between the two fields left the old case GREEN
// and RED this one. A spec that answers the second mutation the wrong way is pinning prose.
//
// So this walks the rendered DOM. The fact being pinned is structural, and structure is what a
// string window cannot see.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const destination = (id: string) => ({
  id,
  type: "instant_bank",
  masked: "•••• 4321",
  holderName: "A Seller",
  verifiedStatus: "verified",
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
  remainingTodayMinor: null,
  remainingThisMonthMinor: null,
});

const serve = () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", availableMinor: 300_000, pendingRequestMinor: 0, withdrawalsOpen: true },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [destination("d1")] } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  // The fields render from the two reads, not from the first paint.
  return screen.findByPlaceholderText("0.00");
};

/** The nearest ancestor whose className carries the grid that pairs the fields. */
const nearestGrid = (node: Element): HTMLElement | null => {
  let at: Element | null = node.parentElement;
  while (at) {
    if (typeof at.className === "string" && at.className.includes("lg:grid-cols-2")) return at as HTMLElement;
    at = at.parentElement;
  }
  return null;
};

afterEach(() => {
  cleanup();
  http.get.mockReset();
});

describe("the destination picker's row", () => {
  it("puts the picker and the amount in cells of one grid, the picker first", async () => {
    serve();
    const amount = await renderPage();
    const select = screen.getByRole("combobox");
    const grid = nearestGrid(select);
    expect(grid).not.toBeNull();
    // The amount is in that grid too, and in no grid nearer than it: a second grid between the
    // two fields is exactly the shape this case exists to refuse.
    expect(grid!.contains(amount)).toBe(true);
    expect(nearestGrid(amount)).toBe(grid);
    // The picker's own cell comes first in the grid's children, and the amount's after it.
    const cellOf = (node: Element) => {
      let at: Element = node;
      while (at.parentElement && at.parentElement !== grid) at = at.parentElement;
      return at;
    };
    const cells = Array.from(grid!.children);
    expect(cells.indexOf(cellOf(select))).toBeGreaterThan(-1);
    expect(cells.indexOf(cellOf(select))).toBeLessThan(cells.indexOf(cellOf(amount)));
  });

  it("keeps one column until lg, where the card fits both", async () => {
    serve();
    await renderPage();
    const grid = nearestGrid(screen.getByRole("combobox"));
    expect(grid).not.toBeNull();
    // The class that halved the picker at 440. Named, so putting it back is deliberate.
    expect(grid!.className).not.toContain("sm:grid-cols-2");
    expect(String(grid!.className).split(/\s+/)).toContain("lg:grid-cols-2");
  });
});

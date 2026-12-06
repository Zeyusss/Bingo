/**
 * @jest-environment jsdom
 */
// The abandoned-carts page asked for hours=0.1 (six minutes) in both the list
// and the stats fetch, offered a "Recent (Last 24h)" filter inside a list that
// already excluded anything newer than six minutes, and named no window on
// screen. One window now drives both fetches and is printed on the page.
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("../../apps/admin-ui/src/app/dashboard/abandoned-carts/AbandonmentFunnel", () => ({
  __esModule: true,
  default: () => null,
}));

import AbandonedCartsPage from "../../apps/admin-ui/src/app/dashboard/abandoned-carts/page";

afterEach(cleanup);

it("asks both endpoints for the same 24 hour window and says so on screen", async () => {
  const fetchMock = jest.fn(async (url: string) => ({
    json: async () =>
      url.includes("/stats")
        ? { success: true, data: { totalCarts: 0, totalValue: 0, emailsSent: 0, recoveryRate: "0%" } }
        : {
            success: true,
            data: [],
            totalItems: 0,
            totalPages: 1,
            currentPage: 1,
            excluded: { total: 3, outOfStock: 1, unpublishedProduct: 0, alreadyOrdered: 2, accountMissing: 0 },
          },
  }));
  (global as any).fetch = fetchMock;

  render(React.createElement(AbandonedCartsPage));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  const urls = fetchMock.mock.calls.map(([url]) => String(url));
  expect(urls).toHaveLength(2);
  for (const url of urls) expect(url).toContain("hours=24");
  expect(urls.some((url) => url.includes("hours=0.1"))).toBe(false);

  expect(screen.getByText(/carts idle for 24 hours or more/i)).toBeTruthy();
  // The carts the list leaves out are accounted for, with the reasons.
  await waitFor(() =>
    expect(
      screen.getByText(/3 more carts are not listed.*1 out of stock, 2 buyer already ordered/)
    ).toBeTruthy()
  );
  // No filter that contradicts the window.
  expect(screen.queryByText(/Recent \(Last 24h\)/)).toBeNull();
});

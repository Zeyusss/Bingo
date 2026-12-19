/**
 * @jest-environment jsdom
 */
// The block that shows the shops which cannot withdraw at all. The queue above it lists requests,
// and a shop with a balance and no request is not a row on it - so this block is the only admin
// surface that can say the shop exists.
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args) },
}));

import ShopsWithoutALiveDestination from "../../apps/admin-ui/src/app/dashboard/withdrawals/ShopsWithoutALiveDestination";

const renderBlock = () =>
  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      React.createElement(ShopsWithoutALiveDestination, { railLabels: "Stripe Connect" }),
    ),
  );

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const shop = (over: any = {}) => ({
  shopId: "shop-1",
  shopName: "Retired Rail Shop",
  sellerId: "seller-1",
  availableMinor: 25000,
  state: "all_retired",
  destinationCount: 1,
  defaultRetired: true,
  ...over,
});

it("says nothing at all when no shop is stuck", async () => {
  // A block that reports zero is a block that trains people to ignore it.
  getMock.mockResolvedValue({ data: { shops: [], count: 0, hasMore: false, figuresAsOf: null } });
  const { container } = renderBlock();
  await waitFor(() => expect(getMock).toHaveBeenCalled());
  await waitFor(() => expect(container.textContent).toBe(""));
});

it("names the two states differently, because they are fixed differently", async () => {
  getMock.mockResolvedValue({
    data: {
      shops: [
        shop(),
        shop({ shopId: "shop-2", shopName: "Nothing Saved Shop", state: "none_saved", destinationCount: 0, defaultRetired: false, availableMinor: 10000 }),
      ],
      count: 2,
      hasMore: false,
      figuresAsOf: "2026-12-19T08:00:00.000Z",
    },
  });
  renderBlock();

  await waitFor(() => expect(screen.getByText(/2 shops hold money they cannot withdraw/)).toBeTruthy());
  // Every saved destination is retired: the fix is to add another.
  expect(
    screen.getByText(/has one payout destination, on Stripe Connect, which we no longer pay/),
  ).toBeTruthy();
  // None saved: the fix is to add the first, and telling them to "check the destination" would
  // send them looking for something that is not there.
  expect(screen.getByText(/has no payout destination saved/)).toBeTruthy();
  // The balance each shop cannot reach, from the same figures the queue reads.
  expect(screen.getByText(/250\.00 EGP can be withdrawn once a destination is added/)).toBeTruthy();
  // The default is a detail on the row where it is true, and only there.
  expect(screen.getByText(/Their default destination is one of the retired ones\./)).toBeTruthy();
  expect(screen.getAllByText(/Their default destination is one of the retired ones\./)).toHaveLength(1);
});

it("counts every shop in the selection, not just the rows it was given", async () => {
  getMock.mockResolvedValue({
    data: { shops: [shop()], count: 3, hasMore: true, figuresAsOf: "2026-12-19T08:00:00.000Z" },
  });
  renderBlock();

  await waitFor(() => expect(screen.getByText(/3 shops hold money they cannot withdraw/)).toBeTruthy());
  // Saying the list was cut is the difference between a list that is complete and one nobody can
  // tell was cut.
  expect(screen.getByText(/Showing 1 of 3\. The rest are not on this page\./)).toBeTruthy();
});

it("says the balance is unknown rather than printing a zero", async () => {
  getMock.mockResolvedValue({
    data: { shops: [shop({ availableMinor: null })], count: 1, hasMore: false, figuresAsOf: null },
  });
  renderBlock();

  await waitFor(() => expect(screen.getByText(/What the shop can withdraw could not be read\./)).toBeTruthy());
  expect(screen.queryByText(/0\.00 EGP/)).toBeNull();
});

it("says the read failed rather than going quiet", async () => {
  // Silence here would hide exactly the population this block exists to show.
  getMock.mockRejectedValue(new Error("boom"));
  renderBlock();

  await waitFor(() =>
    expect(screen.getByText(/The shops that cannot withdraw could not be read/)).toBeTruthy(),
  );
  expect(screen.queryByText(/shops hold money they cannot withdraw/)).toBeNull();
});

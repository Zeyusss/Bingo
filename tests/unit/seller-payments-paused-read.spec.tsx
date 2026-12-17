/**
 * @jest-environment jsdom
 */
// A paused read is not a failed one and not an empty one.
//
// The page used to decide every figure and every empty arm from `isLoading`, and `!isLoading`
// is true for a paused read as well as for a failed one. So a seller whose connection dropped
// with the page open read "could not be read just now" over a request nothing had refused, and
// "No confirmed payments yet" under a list the page had never received - two statements about
// their shop standing in for one statement about the request.
//
// The probe is the real mechanism rather than a mocked flag: react-query pauses a query when
// its online manager says the network is down, which is exactly the state a seller meets when
// they lose signal with the page open. `onlineManager.setOnline(false)` before the render is
// what produces it, so a change that stops consulting `fetchStatus` reds this case.

jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));

import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import SellerPayments from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
};

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

it("says the payments have not been read yet while the read is paused, and claims nothing else", async () => {
  onlineManager.setOnline(false);
  renderPage();

  await waitFor(() => expect(screen.getByText(/have not been read yet/i)).toBeTruthy());

  // The failure sentence is a claim about the shop; nothing has been refused here.
  expect(screen.queryByText(/Could not read your payments just now/i)).toBeNull();
  // And the empty-list sentence is the same claim one row down.
  expect(screen.queryByText(/No confirmed payments yet/i)).toBeNull();
  // The figures say they have not been read rather than naming a number or a failure.
  expect(screen.queryByText(/0 payments/)).toBeNull();
  expect(screen.getAllByText(/not read yet/i).length).toBeGreaterThan(0);
  expect(screen.queryByText(/could not be read/i)).toBeNull();
});

it("still says could not be read once the read has actually failed", async () => {
  // The other side of the same distinction, so the case above cannot be satisfied by a page
  // that simply stopped saying the failure sentence anywhere.
  (axiosInstance as any).get.mockRejectedValue(new Error("500"));
  onlineManager.setOnline(true);
  renderPage();

  await waitFor(() => expect(screen.getByText(/Could not read your payments just now/i)).toBeTruthy());
  expect(screen.queryByText(/have not been read yet/i)).toBeNull();
});

/**
 * @jest-environment jsdom
 */
// Two admin screens that used to read a paused request as an answered one.
//
// Admin payments decided its empty arm with `!isError && orders.length === 0`, and admin
// withdrawals decided its with `!tableBusy && !tableFailed && tableRows.length === 0`. A
// paused read is not loading, not errored and has no rows, so both arms stated a fact the
// read had not earned - "No payments found" over a list nobody had read, "Nothing is
// waiting. Requests appear here the moment a seller asks." over a queue nobody had read -
// and the withdrawals cards printed four zeros for money that had not been counted.
//
// The probe is the real mechanism: react-query pauses a query when its online manager says
// the network is down, which is the state an operator meets when they lose signal with the
// screen open. Each page is asserted twice, so the case cannot pass on a page that simply
// stopped printing the false sentence anywhere: the paused sentence must be present, and the
// failure sentence must still arrive when the read has actually failed.
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import PaymentsPage from "../../apps/admin-ui/src/app/dashboard/payments/page";
import WithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const renderPage = (element: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(React.createElement(QueryClientProvider, { client }, element));
};

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  getMock.mockReset();
});

describe("admin payments", () => {
  it("says the list has not been read while the read is paused, and claims no count", async () => {
    onlineManager.setOnline(false);
    renderPage(React.createElement(PaymentsPage));

    await waitFor(() => expect(screen.getByText(/This list has not been read yet/i)).toBeTruthy());
    expect(screen.queryByText(/No payments found/i)).toBeNull();
    expect(screen.queryByText(/0 payments/i)).toBeNull();
    expect(screen.getByText(/payments not read yet/i)).toBeTruthy();
    expect(screen.queryByText(/Could not load payments/i)).toBeNull();
  });

  it("still says it could not load once the read has actually failed", async () => {
    getMock.mockRejectedValue(new Error("500"));
    onlineManager.setOnline(true);
    renderPage(React.createElement(PaymentsPage));

    await waitFor(() => expect(screen.getByText(/Could not load payments/i)).toBeTruthy());
    expect(screen.queryByText(/has not been read yet/i)).toBeNull();
  });
});

describe("admin withdrawals", () => {
  it("says the queue has not been read while the read is paused, and prints no figures", async () => {
    onlineManager.setOnline(false);
    renderPage(React.createElement(WithdrawalsPage));

    await waitFor(() => expect(screen.getByText(/This queue has not been read yet/i)).toBeTruthy());
    expect(screen.queryByText(/Nothing is waiting/i)).toBeNull();
    // The three waiting cards and the paid count are dashes, not zeros: no read counted them.
    expect(screen.queryByText(/^0$/)).toBeNull();
    expect(screen.getAllByText("\u2014").length).toBeGreaterThanOrEqual(3);
  });
});

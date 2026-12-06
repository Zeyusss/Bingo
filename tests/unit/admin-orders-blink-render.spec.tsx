/**
 * @jest-environment jsdom
 */
// The blink on a page change.
//
// #483's report was that a page change collapsed the admin orders table to one
// "Loading orders..." row, dropped the pager and printed 0 for the length of the
// request. The fix was placeholderData: keepPreviousData. The other render tests
// fake react-query with a synchronous mock, so they have no fetching state at all
// and would pass with the blink back. This one uses the real QueryClient and a
// promise it controls, and looks at the screen while the next page is in flight.
import React from "react";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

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

import OrdersPage from "../../apps/admin-ui/src/app/dashboard/orders/page";

const orderPage = (page: number) => ({
  orders: [{ id: `00000000000000000000000${page}`, status: "Delivered", total: 100, user: { name: `Buyer page ${page}` } }],
  currentPage: page,
  totalPages: 3,
  total: 30,
});

const deferred = () => {
  let resolve: (value: any) => void = () => {};
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("keeps the rows, the pager and the count on screen while the next page loads", async () => {
  const first = deferred();
  const second = deferred();
  const calls: any[] = [];
  getMock.mockImplementation((url: string) => {
    calls.push(url);
    return calls.length === 1 ? first.promise : second.promise;
  });

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    React.createElement(QueryClientProvider, { client }, React.createElement(OrdersPage)),
  );

  await act(async () => {
    first.resolve({ data: orderPage(1) });
  });
  await waitFor(() => expect(screen.getByText("Buyer page 1")).toBeTruthy());
  expect(screen.getByText(/Page 1 of 3/)).toBeTruthy();

  // Page 2 is requested and the answer is held back: this is the window #483
  // was about.
  fireEvent.click(screen.getByText("Next"));
  await waitFor(() => expect(calls.length).toBe(2));

  expect(screen.queryByText("Loading orders...")).toBeNull();
  expect(screen.getByText("Buyer page 1")).toBeTruthy();
  expect(screen.getByText(/Page 1 of 3/)).toBeTruthy();

  // The answer lands and the screen moves on.
  await act(async () => {
    second.resolve({ data: orderPage(2) });
  });
  await waitFor(() => expect(screen.getByText("Buyer page 2")).toBeTruthy());
  expect(screen.getByText(/Page 2 of 3/)).toBeTruthy();
});

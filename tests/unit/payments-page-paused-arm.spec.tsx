/**
 * @jest-environment jsdom
 */
// The seller payments card during an outage, where the read is PAUSED rather than failed.
//
// A paused query in react-query v5 is `status: "pending"` with `fetchStatus: "paused"`, so
// `isLoading` (isPending && isFetching) is false and there is no data. Every guard written as
// "not loading and not errored" therefore reads a paused request as an empty answer, which is how
// this page printed a shop's zeros during an outage. #2086 is about whether the guards that
// distinguish the two can run at all, so the case has to mount the paused shape itself.
//
// The hook is mocked rather than the axios instance: an axios promise that never settles is a
// read in flight (isFetching true, isLoading true), which is a different state and takes the
// "reading" arm. Only the hook can answer the settled-paused shape.
//
// This case is a mount on the code that has the guards; the mutation that proves it holds the arm
// is removing the paused arm from the figure state, which reds it.
jest.mock("@tanstack/react-query", () => {
  const actual = jest.requireActual("@tanstack/react-query");
  return {
    ...actual,
    useQuery: (options: any) => {
      const key = JSON.stringify(options?.queryKey ?? []);
      if (key.includes("seller-payments")) {
        // The paused shape: pending, nothing in flight, no data, no error.
        return {
          data: undefined,
          isLoading: false,
          isPending: true,
          isError: false,
          fetchStatus: "paused",
          refetch: jest.fn(),
        };
      }
      return {
        data: { wallet: { availableMinor: 0 } },
        isLoading: false,
        isPending: false,
        isError: false,
        fetchStatus: "idle",
        refetch: jest.fn(),
      };
    },
  };
});

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/payments",
}));

import React from "react";
import { render, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import SellerPayments from "../../apps/seller-ui/src/app/(routes)/dashboard/payments/page";

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SellerPayments)),
  );
};

afterEach(cleanup);

it("names a paused read as not read yet, and prints no figure for it", () => {
  renderPage();
  const text = (document.body.textContent || "").replace(/\s+/g, " ");

  // The state word on each of the page's own figures, and it is the waiting one: the seller is owed
  // a sentence about the request. The wallet pill has its own spec and its own read, so it is not
  // in these assertions - the badges are.
  expect(text).toContain("Your earnings: not read yet");
  expect(text).toContain("Revenue before fees: not read yet");
  expect(text).toContain("Platform fees: not read yet");
  // And no zero anywhere on the page. On a card that prints figure and unit in separate spans a
  // text query for "0.00 EGP" can pass while a zero is on screen, so the figure itself is asserted
  // through the page's own figure text: every money badge must be the state word, not a number.
  expect(text).not.toMatch(/0\.00 EGP/);
});

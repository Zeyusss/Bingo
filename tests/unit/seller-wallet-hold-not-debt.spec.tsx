/**
 * @jest-environment jsdom
 */
// Row 1183, the seller's own page: a shop holding 1,000 against a 1,000 request that nobody has
// decided used to read as 1,000 in debt - an amber shortfall sentence, over a balance that had
// nothing to withdraw. The 1,000 was counted twice, once as the request and once as the freeze.
//
// With the owed figure defined from debits and the hold alone, this state is 0 available and 0
// owed: no amber sentence, the grey clause saying where the 1,000 is, and the request shown on
// the waiting card. The negative below is the amber sentence itself, not a fixture that never
// carried a shortfall - the wallet in this fixture carries heldMinor and pendingRequestMinor
// both at 1,000, which is exactly the state that used to produce one.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// The wallet as the endpoint now answers it for this shop: 1,000 held, 1,000 requested, nothing
// available and nothing owed.
const serve = (wallet: Record<string, any>) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: true,
            caveat: "These figures are what the platform has recorded for your shop so far.",
            ...wallet,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [] } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("reads zero owed when a request and a hold are the same money", async () => {
  serve({
    availableMinor: 0,
    owedMinor: 0,
    pendingRequestMinor: 100000,
    heldMinor: 100000,
    refundReservedMinor: 0,
    // The endpoint always answers these three; the fixture carried them implicitly as zero
    // through the page's old defaults. They are stated here because an absent one is now a
    // different state - the page says it could not read the figure rather than explaining the
    // balance without it.
    pendingReleaseMinor: 0,
    awaitingRemittanceMinor: 0,
    withdrawnMinor: 0,
  });

  renderPage();

  // The headline is zero, and no minus sign reaches the screen.
  await waitFor(() => expect(screen.getAllByText(/0\.00 EGP/).length).toBeGreaterThanOrEqual(1));
  expect(screen.queryByText(/-1,000\.00 EGP/)).toBeNull();
  expect(screen.queryByText(/-0\.00 EGP/)).toBeNull();
});

it("says nothing about a shortfall, and names the hold instead", async () => {
  serve({
    availableMinor: 0,
    owedMinor: 0,
    pendingRequestMinor: 100000,
    heldMinor: 100000,
    refundReservedMinor: 0,
    // The endpoint always answers these three; the fixture carried them implicitly as zero
    // through the page's old defaults. They are stated here because an absent one is now a
    // different state - the page says it could not read the figure rather than explaining the
    // balance without it.
    pendingReleaseMinor: 0,
    awaitingRemittanceMinor: 0,
    withdrawnMinor: 0,
  });

  renderPage();

  await waitFor(() => expect(screen.getByText(/is on hold while we settle a case/)).toBeTruthy());
  // The amber sentence is the thing that used to be wrong here, so its absence is the case.
  expect(screen.queryByText(/short:/)).toBeNull();
  expect(screen.queryByText(/more has come off your balance/)).toBeNull();
  expect(screen.queryByText(/A hold is not a movement/)).toBeNull();
});

it("shows the request on the waiting card, which is where the 1,000 now appears", async () => {
  serve({
    availableMinor: 0,
    owedMinor: 0,
    pendingRequestMinor: 100000,
    // The card prints the split the endpoint sends (row 1220): this request is pending, so its
    // 1,000 is waiting on a decision and not on a payment.
    awaitingDecisionMinor: 100000,
    awaitingPaymentMinor: 0,
    heldMinor: 100000,
    refundReservedMinor: 0,
    pendingReleaseMinor: 0,
    // The same three figures, for the same reason: the endpoint sends them, and the clause that
    // ranks the buckets cannot rank one it was not given.
    awaitingRemittanceMinor: 0,
    withdrawnMinor: 0,
  });

  renderPage();

  // Two places carry 1,000.00: the hold clause and the waiting card. Neither is a debt.
  await waitFor(() =>
    expect(screen.getAllByText(/1,000\.00 EGP/).length).toBeGreaterThanOrEqual(2),
  );
  expect(screen.getByText(/Requests we have not decided yet/)).toBeTruthy();
});

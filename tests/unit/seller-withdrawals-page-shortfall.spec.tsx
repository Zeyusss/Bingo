/**
 * @jest-environment jsdom
 */
// What the withdrawals page shows when the balance is under zero.
//
// The ledger's sum can go negative - a chargeback for more than the shop has earned - and the
// screen must not print that. A headline of minus 200.00 above a form that offers "up to 0.00"
// is two numbers disagreeing about the same thing, and the seller cannot tell which one the
// request will be measured against. So the endpoint sends zero plus the shortfall on its own
// line, and this renders the page to check the two arrive as one story.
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

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (wallet: Record<string, any>) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            pendingRequestMinor: 0,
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

it("shows nothing available and the shortfall, never a negative headline", async () => {
  serve({ availableMinor: 0, owedMinor: 20000 });

  renderPage();

  // Two places say 0.00 - the headline and the form's "you can withdraw up to" - and that is
  // the point: the number the seller reads and the number the request is measured against are
  // the same one.
  await waitFor(() => expect(screen.getAllByText(/0\.00 EGP/).length).toBeGreaterThanOrEqual(2));
  expect(screen.getByText(/You can withdraw up to 0\.00 EGP right now/)).toBeTruthy();
  const shortfall = screen.getByText(/200\.00 EGP short/);
  expect(shortfall.textContent).toContain("refunds and chargebacks");
  expect(shortfall.textContent).toContain("New orders pay that down");
  // The minus sign never reaches the screen.
  expect(screen.queryByText(/-200\.00 EGP/)).toBeNull();
});

it("says nothing about a shortfall when the balance is positive", async () => {
  serve({ availableMinor: 45000, owedMinor: 0 });

  renderPage();

  await waitFor(() => expect(screen.getByText("450.00 EGP")).toBeTruthy());
  expect(screen.queryByText(/short:/)).toBeNull();
});

// The clause that names the bucket explaining a lower-than-expected available figure. One
// clause, only when a bucket is non-zero, and never beside the shortfall sentence.
it("names the bucket holding the money when a case is holding it", async () => {
  serve({ availableMinor: 27000, owedMinor: 0, heldMinor: 18000, pendingReleaseMinor: 0 });

  renderPage();

  await waitFor(() => expect(screen.getByText("270.00 EGP")).toBeTruthy());
  const clause = screen.getByText(/is on hold while we settle a case/);
  expect(clause.textContent).toContain("180.00 EGP");
  // The two figures and the shortfall sentence are untouched by the clause.
  expect(screen.queryByText(/short:/)).toBeNull();
});

it("says nothing extra when the grey reserved-refunds sentence already explains it", async () => {
  serve({ availableMinor: 27000, owedMinor: 0, refundReservedMinor: 18000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/is going back to buyers/)).toBeTruthy());
  expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
  expect(screen.queryByText(/not released yet/)).toBeNull();
});

// The state the reviewer rendered and none of us had listed: reserved refunds and a hold at the
// same time. Hiding the clause left the hold unaccounted for - a seller who earned 380.00 sees
// 150.00, is told 180.00 is going back to buyers, and the other 50.00 appears nowhere - so the
// two amounts share one sentence instead. One paragraph, whichever shape it is in: a second
// paragraph of the same class about the same figure reads as a competing explanation.
it("names reserved refunds and a hold in one sentence when both are present", async () => {
  serve({ availableMinor: 22000, owedMinor: 0, refundReservedMinor: 18000, heldMinor: 5000 });

  renderPage();

  await waitFor(() =>
    expect(
      screen.getByText(
        /180\.00 EGP of your earnings is going back to buyers in refunds that have not finished processing, and 50\.00 EGP is on hold while we settle a case on one of your orders\. Neither is part of the figure above\./,
      ),
    ).toBeTruthy(),
  );
  // The standalone grey sentence is gone, and so is the clause: one explanation, not three.
  expect(screen.queryByText(/processing\. It is not part of the figure above\./)).toBeNull();
  expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
});

it("names no bucket when every bucket is zero", async () => {
  serve({ availableMinor: 45000, owedMinor: 0 });

  renderPage();

  await waitFor(() => expect(screen.getByText("450.00 EGP")).toBeTruthy());
  expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
  expect(screen.queryByText(/has already been paid out to you/)).toBeNull();
  expect(screen.queryByText(/not released yet/)).toBeNull();
});

it("keeps the clause off the screen while there is a shortfall to explain", async () => {
  serve({ availableMinor: 0, owedMinor: 20000, heldMinor: 18000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  // One explanation at a time: the amber sentence owns the shortfall state.
  expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
});

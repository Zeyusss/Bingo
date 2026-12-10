/**
 * @jest-environment jsdom
 */
// The closed withdrawals panel says what it can see, and never claims nothing is held.
//
// It used to read "the button below turns on the day payouts open". There is no such day:
// withdrawals are gated on WITHDRAWALS_OPEN, a constant set to false with no environment
// variable, settings row, admin control or scheduled date anywhere in the tree that can turn it
// on. So the page promised a seller a day that the product cannot reach, on the page where their
// money is. It then printed the route's own refusal, which fixed the day and introduced a second
// defect: that refusal ends "Nothing has been requested and nothing has been held", which is true
// of one attempt and false of an account. A case hold comes from the ledger, not from a
// withdrawal request, so the balance card directly above the panel can read "450.00 EGP is on
// hold while we settle a case" while the panel promises nothing is held. The constant keeps its
// sentence for the refusal; the panel now prints its own, and the cases below hold it to that.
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
import { WITHDRAWALS_CLOSED_REASON } from "@packages/utils/seller-payout-destinations";
import { CLOSED_PANEL_SENTENCE } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";
import { formatEgp } from "@packages/utils/currency";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const renderPage = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnMount: false } },
  });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

beforeEach(() => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          // The server says withdrawals are closed, which is what WITHDRAWALS_OPEN makes it say.
          wallet: { currency: "EGP", withdrawalsOpen: false, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0 },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("prints the panel's own sentence, promises no day, and does not print the route's refusal", async () => {
  renderPage();

  await waitFor(() => expect(screen.getByText(CLOSED_PANEL_SENTENCE)).toBeTruthy());

  // The sentence that was there before is gone from the rendered page.
  expect(document.body.textContent).not.toMatch(/the day payouts open/i);
  // What is there is about what the figure means, not a day it turns on.
  expect(document.body.textContent).toMatch(/refunds and chargebacks/i);
  // The refusal keeps its words for the refusal. This assertion is the one that stops the
  // panel quietly printing them again: "Nothing has been requested and nothing has been
  // held" is a claim about the whole account, and this screen cannot make it.
  expect(document.body.textContent).not.toContain(WITHDRAWALS_CLOSED_REASON);
});

// The failure this cut exists for, driven with the state that produced it: a case hold on the
// account while withdrawals are closed. The page says both things, and the panel must not
// promise that nothing is held while the card above it names the amount that is.
it("does not claim nothing is held while a case hold is on the account", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            withdrawalsOpen: false,
            availableMinor: 0,
            owedMinor: 45000,
            heldMinor: 45000,
            pendingRequestMinor: 0,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });

  renderPage();

  await waitFor(() => expect(document.body.textContent).toMatch(/is on hold while we settle a case/i));
  expect(document.body.textContent).not.toMatch(/nothing has been held/i);
});

// The other direction, so the case above is not one that passes on a page that never loaded:
// with the wallet reporting withdrawals open, the refusal is not on the page at all.
it("does not print the closed reason when the wallet says withdrawals are open", async () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0 },
        },
      });
    }
    return Promise.resolve({
      data: { success: true, destinations: [], rails: [], coolingMinutes: 1440, withdrawals: [] },
    });
  });

  renderPage();

  // The wallet has landed: the balance is drawn rather than the loading dash.
  await screen.findAllByText(formatEgp(45000 / 100));
  expect(screen.queryByText(WITHDRAWALS_CLOSED_REASON)).toBeNull();
});

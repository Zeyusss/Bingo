/**
 * @jest-environment jsdom
 */
// A destination added or changed today cannot be paid for a day, and the page used to say
// nothing about it: the dropdown offered it like any other, the amount field invited a figure,
// and the only statement about the wait arrived as a 400 after the seller had typed one. The
// rule is the request route's; what this renders is that the screen states it in the two places
// a seller looks - the option they pick and the sentence under the field - and names the hour
// rather than "cannot be paid yet", which is a fact nobody can act on.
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
import { fireEvent, render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// The opening time is relative to now so the sentence's "in N hours" and the label agree
// whatever day the suite runs on.
const OPENS_AT = new Date(Date.now() + 23 * 60 * 60 * 1000).toISOString();

const serve = () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: {
            currency: "EGP",
            availableMinor: 300_000,
            pendingRequestMinor: 0,
            withdrawalsOpen: true,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: {
          destinations: [
            {
              id: "dest-1",
              type: "bank_card",
              masked: "•••• 4321",
              holderName: "Zeyad Ali",
              verifiedStatus: "verified",
              payableAfter: OPENS_AT,
              capability: { state: "live", payable: true, reason: null },
              sentTodayMinor: 0,
              sentThisMonthMinor: 0,
            },
          ],
        },
      });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("marks a destination that is still cooling, in the option and above the field, with the hour it opens", async () => {
  serve();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));

  // The option says it, so the choice is not dressed as payable.
  await waitFor(() => expect(screen.getByRole("option", { name: /opens/i })).toBeTruthy());
  const option = screen.getByRole("option", { name: /opens/i });
  // The short form, because the full stamp did not fit the select: rendered in the page's own
  // DOM at 1024 it read "opens 11 December 2026 at 09:2" with the minutes cut off.
  expect(option.textContent).toMatch(/opens in \d{1,2} hours?/);
  expect(option.textContent).not.toMatch(/opens in .*\d{4} at/);

  // And the field states the rule and the instant, neither of which repeats the option.
  const wait = screen.getByText(/cannot be paid on the same day it is added/);
  expect(wait.textContent).toMatch(/It opens on \d{1,2} \w+ \d{4} at \d{2}:\d{2}/);

  // Nothing can be asked for on it, so the button is not offered as a way forward - even with
  // an amount typed, which is the state the seller reaches after reading the sentence above.
  fireEvent.change(screen.getByPlaceholderText("0.00"), { target: { value: "3000" } });
  const button = screen.getByRole("button", { name: /request withdrawal/i }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
});

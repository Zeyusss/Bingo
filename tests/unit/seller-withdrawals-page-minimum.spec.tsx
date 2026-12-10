/**
 * @jest-environment jsdom
 */
// The page offered an amount the request route refuses. The channel's floor is a fact the
// ceiling module computes on every branch and hands over as `minimumMinor`, and the screen
// threw it away: on instant_bank, whose smallest payout is 112.00, typing 100.00 left the hint
// unchanged, said nothing about a minimum anywhere, and left "Request withdrawal" enabled. The
// server answered 400. Measured on the built page at 1d60de62 before this case existed.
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
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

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
              type: "instant_bank",
              masked: "•••• 4321",
              holderName: "Zeyad Ali",
              verifiedStatus: "verified",
              payableAfter: null,
              capability: { state: "live", payable: true, reason: null },
              remainingTodayMinor: null,
              remainingThisMonthMinor: null,
            },
          ],
        },
      });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  serve();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));
};

const amountField = () => screen.getByPlaceholderText("0.00");
const requestButton = () =>
  screen.getByRole("button", { name: /Request withdrawal/ }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("says the channel's floor before it is refused, and refuses an amount under it", async () => {
  renderPage();
  await waitFor(() => expect(amountField()).toBeTruthy());

  // The floor is on the screen before anything is typed, beside the ceiling and in the same
  // register, so a seller is not left to discover it from a dead button.
  await waitFor(() =>
    expect(document.body.textContent).toContain("The smallest payout on this channel is 112.00 EGP."),
  );

  fireEvent.change(amountField(), { target: { value: "100" } });
  // Under the floor: the field says the floor and the button is not a way forward.
  expect(screen.getByText(/The smallest payout on this channel is 112\.00 EGP\./)).toBeTruthy();
  expect(requestButton().disabled).toBe(true);

  // At the floor the request is allowed again, and the sentence under the field is the
  // ceiling's rather than the floor's.
  fireEvent.change(amountField(), { target: { value: "112" } });
  expect(requestButton().disabled).toBe(false);
  expect(document.body.textContent).toContain("You can withdraw up to");
});

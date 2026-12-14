/**
 * @jest-environment jsdom
 */
// The picker's options name the destination. The states a destination can be in are the
// amber lines under the field, and they used to be suffixes on the option as well - which is
// the one place that cannot fit them: the row is a half-width column whenever the form lays
// out two-up, and the browser ellipsised the text mid-word at 1024 and at 1440.
//
// Measured, not read off the CSS: the frames are in the PR body. What this file pins is the
// two facts a frame cannot keep green - the option's whole text, and that both states are
// still said somewhere on the screen once they leave the option.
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
import { render, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// One destination in both states at once, which is the shape whose label was longest: the rail
// cannot be paid yet, and nobody has checked the account name.
const serve = () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement: [],
          wallet: { currency: "EGP", availableMinor: 300_000, pendingRequestMinor: 0, withdrawalsOpen: true },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({
        data: {
          destinations: [
            {
              id: "dest-a",
              type: "bank_card",
              masked: "•••• 4321",
              holderName: "Zeyad Ali",
              verifiedStatus: "pending",
              capability: { state: "live", payable: false, reason: "This rail cannot be paid yet." },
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

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the destination picker's option text", () => {
  it("names the destination only, with neither state as a suffix", async () => {
    serve();
    renderPage();
    // An exact string, not a pattern: a pattern matches a label that has a suffix appended,
    // which is the defect this case exists for.
    const option = await screen.findByRole("option", { name: "Bank card or account · •••• 4321" });
    expect(option.textContent).toBe("Bank card or account · •••• 4321");
  });

  it("still says both states under the field, so leaving the option loses nothing", async () => {
    serve();
    renderPage();
    await screen.findByRole("option", { name: "Bank card or account · •••• 4321" });
    // The verification wait, in the panel's own words.
    expect(screen.getByText(/This account has not been checked yet/)).toBeTruthy();
    // And the rail's own reason for not being payable, plus the way out when none can be paid.
    expect(screen.getByText(/This rail cannot be paid yet/)).toBeTruthy();
    expect(screen.getByText(/None of your saved destinations can be paid yet/)).toBeTruthy();
  });
});

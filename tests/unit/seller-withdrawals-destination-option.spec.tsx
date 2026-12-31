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

// The same page with the destinations this case chooses, so a case can serve a pair of rows
// rather than the one row above.
const serveRows = (destinations: unknown[]) => {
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
      return Promise.resolve({ data: { destinations } });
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

// Two unnamed rows of one rail that share a mask, which is the only shape the account-name suffix
// exists for: the rail and the mask alone would print the same words twice, and the seller choosing
// between them would have nothing to choose on.
//
// No other case in the tree reaches this arm. The two cases above drive it through a fixture that has
// no `label` key at all, on a single row, so `railTwins.length > 1` is false for them and the suffix
// could be deleted with this file green. A later reader adding a `label` to that fixture would unpin
// the arm silently, which is worth more than the case: the arm is pinned here, on two rows, and
// nowhere else.
describe("two unnamed rows of one rail and one mask", () => {
  const unnamed = (id: string, holderName: string) => ({
    id,
    type: "vodafone",
    masked: "•••• 5678",
    holderName,
    verifiedStatus: "verified",
    capability: { state: "live", payable: true, reason: null },
    sentTodayMinor: 0,
    sentThisMonthMinor: 0,
  });

  it("tells them apart by the account name, which is the only fact the row carries", async () => {
    serveRows([unnamed("dest-a", "Zeyad Ali"), unnamed("dest-b", "Mona Ali")]);
    renderPage();
    const first = await screen.findByRole("option", { name: "Vodafone Cash · •••• 5678 · Zeyad Ali" });
    const second = await screen.findByRole("option", { name: "Vodafone Cash · •••• 5678 · Mona Ali" });
    expect(first.textContent).toBe("Vodafone Cash · •••• 5678 · Zeyad Ali");
    expect(second.textContent).toBe("Vodafone Cash · •••• 5678 · Mona Ali");
  });

  it("leaves the account name off an unnamed row that collides with nothing", async () => {
    // The other half of the condition: a suffix on every unnamed row would name a fact the screen
    // does not need, and the pair above would still pass with it.
    serveRows([unnamed("dest-a", "Zeyad Ali")]);
    renderPage();
    const only = await screen.findByRole("option", { name: "Vodafone Cash · •••• 5678" });
    expect(only.textContent).toBe("Vodafone Cash · •••• 5678");
  });
});

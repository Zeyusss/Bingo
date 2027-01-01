/**
 * @jest-environment jsdom
 */
// The dashboard page's own reading of the wallet.
//
// The card's spec hands MetricsOverview a reading directly, so it never runs the guard that turns
// the wallet endpoint's payload into one. That guard is where a payload with no figure becomes a
// balance: `Number(null)` is 0 and finite, so a check built on Number() alone answers "read, zero"
// for a read that returned nothing, and the card prints "0.00 EGP" over it - the defect #1846
// fixed on the payments page, one screen over.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard",
}));

// Everything but the cards under test: the money card is the real component, so the guard and the
// card it feeds are exercised together.
jest.mock("apps/seller-ui/src/shared/components/dashboard/RevenueChart", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("apps/seller-ui/src/shared/components/dashboard/RecentOrdersTable", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("apps/seller-ui/src/shared/components/dashboard/TopSellingProducts", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("apps/seller-ui/src/shared/components/verification/VerificationStatusCard", () => ({
  __esModule: true,
  default: () => null,
}));

// The stats the earnings card prints, so a figure on that card cannot be mistaken for the balance.
jest.mock("apps/seller-ui/src/hooks/useDashboardData", () => ({
  useSystemStats: () => ({
    data: {
      totalProducts: 1,
      activeListings: 1,
      ordersToday: 1,
      salesTotal: 2700,
      totalRevenue: 2700,
      refundsTotal: 0,
      earningsTotal: 2700,
      lossesDeductedTotal: 0,
      lossesExceedingEarningTotal: 0,
      unpricedCount: 0,
      atRiskTotal: 0,
      connectedAccountLossTotal: 0,
      conversionRate: 10,
      averageRating: 4.5,
      shopHiddenReason: null,
    },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
}));

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import DashboardPage from "../../apps/seller-ui/src/app/(routes)/dashboard/page";

const http = axiosInstance as any;

const seller = {
  id: "seller-1",
  name: "Zeyad Ali",
  email: "dght839@gmail.com",
  isVerified: true,
  verificationStatus: "Approved",
  shop: { id: "shop-1", name: "Atelier" },
};

const serveWallet = (payload: any) => {
  http.get.mockImplementation((url: string) => {
    if (String(url).includes("/seller/wallet")) return Promise.resolve({ data: payload });
    if (String(url).includes("/api/logged-in-seller")) {
      return Promise.resolve({ data: { success: true, seller } });
    }
    if (String(url).includes("get-seller-notifications")) {
      return Promise.resolve({ data: { notifications: [], meta: { unreadCount: 0 } } });
    }
    return Promise.resolve({ data: {} });
  });
};

const renderDashboard = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <DashboardPage />
    </QueryClientProvider>,
  );
};

// The money card's own words, cut out of the page: the earnings card prints a figure of its own and
// an assertion about the balance must not be satisfied by it.
const balanceCard = (text: string) =>
  text.slice(text.indexOf("Available to withdraw"), text.indexOf("Conversion Rate"));

beforeEach(() => {
  cleanup();
  localStorage.clear();
  http.get.mockReset();
});

it("prints no balance for a wallet payload that carries no figure", async () => {
  serveWallet({ wallet: { availableMinor: null, withdrawalsOpen: true } });
  renderDashboard();

  await screen.findByText("Available to withdraw");

  await waitFor(() => {
    const text = balanceCard(document.body.textContent || "");
    expect(text).toContain("could not be read just now");
    expect(text).not.toMatch(/\d+\.\d{2} EGP/);
  });
});

it("still prints a real zero as zero", async () => {
  // Without this, a card that never printed a balance would pass the case above. Zero is a fact
  // about the shop and must read as one; a payload with no figure is not.
  serveWallet({ wallet: { availableMinor: 0, withdrawalsOpen: true } });
  renderDashboard();

  await screen.findByText("Available to withdraw");

  await waitFor(() => {
    const text = balanceCard(document.body.textContent || "");
    expect(text).toContain("0.00 EGP");
    expect(text).not.toContain("could not be read");
  });
});

it("prints the shop's own hold from the wallet payload", async () => {
  // The page turns the payload into a reading, so the term on screen is the term the endpoint
  // sent. The card used to print the platform default here, which is a claim about a different
  // shop's money whenever sellers.releaseDelayDays is set.
  serveWallet({ wallet: { availableMinor: 150000, releaseDelayDays: 3, withdrawalsOpen: true } });
  renderDashboard();

  await screen.findByText("Available to withdraw");

  await waitFor(() => {
    const text = balanceCard(document.body.textContent || "");
    expect(text).toContain("1,500.00 EGP");
    expect(text).toContain("Money is released as soon as the buyer confirms receipt, or 3 days after the sale if they do not.");
    expect(text).not.toContain("Money is released as soon as the buyer confirms receipt, or 7 days after the sale if they do not.");
  });
});

it("prints a zero-day hold as a release on delivery", async () => {
  serveWallet({ wallet: { availableMinor: 150000, releaseDelayDays: 0, withdrawalsOpen: true } });
  renderDashboard();

  await screen.findByText("Available to withdraw");

  await waitFor(() => {
    const text = balanceCard(document.body.textContent || "");
    expect(text).toContain("Money is released as soon as the buyer confirms receipt, or with no wait after the sale if they do not.");
    expect(text).not.toContain("0 days");
  });
});

it("prints a one-day hold as a day", async () => {
  serveWallet({ wallet: { availableMinor: 150000, releaseDelayDays: 1, withdrawalsOpen: true } });
  renderDashboard();

  await screen.findByText("Available to withdraw");

  await waitFor(() => {
    const text = balanceCard(document.body.textContent || "");
    expect(text).toContain("Money is released as soon as the buyer confirms receipt, or a day after the sale if they do not.");
    expect(text).not.toContain("1 days");
  });
});

it("prints the balance and no hold when the payload carried no hold", async () => {
  // The default must not be substituted for a term the payload did not send: during a rolling
  // deploy the new page can meet an older endpoint, and 7 is wrong for any shop that set its own.
  serveWallet({ wallet: { availableMinor: 0, withdrawalsOpen: true } });
  renderDashboard();

  await screen.findByText("Available to withdraw");

  await waitFor(() => {
    const text = balanceCard(document.body.textContent || "");
    expect(text).toContain("0.00 EGP");
    expect(text).toContain("available now.");
    expect(text).not.toMatch(/Money is released/);
  });
});

it("prints a hold of 14 days, which no hardcoded default would", async () => {
  // The case a hardcode cannot survive. A card that printed the platform default, or fell back to
  // it, still prints 7 for every shop, so a payload of 7 (or a payload with no term) can be read as
  // a pass by the wrong code. Fourteen is a shop on a longer hold, and the only value that proves
  // the figure came off the payload.
  serveWallet({ wallet: { availableMinor: 150000, releaseDelayDays: 14, withdrawalsOpen: true } });
  renderDashboard();

  await screen.findByText("Available to withdraw");

  await waitFor(() => {
    const text = balanceCard(document.body.textContent || "");
    expect(text).toContain("1,500.00 EGP");
    expect(text).toContain("Money is released as soon as the buyer confirms receipt, or 14 days after the sale if they do not.");
    expect(text).not.toContain("Money is released as soon as the buyer confirms receipt, or 7 days after the sale if they do not.");
  });
});

it("asks for the unread count as a background read, so a failed poll says nothing", async () => {
  // The same poll on the seller side, and the same rule. This one toasted the gateway's sentence
  // over every page under the dashboard - the withdrawals page among them, where a balance card
  // had already printed the figure the toast said could not be loaded.
  serveWallet({});
  renderDashboard();
  await waitFor(() =>
    expect(http.get).toHaveBeenCalledWith(
      expect.stringContaining("get-seller-notifications"),
      expect.objectContaining({ requestOptions: expect.objectContaining({ quiet: true }) }),
    ),
  );
});

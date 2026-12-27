/**
 * @jest-environment jsdom
 */
// Row 1818. The dashboard's "Your identity has been verified" banner printed
// "Reviewed: —" for every seller, because it read `verificationApprovedAt`, a
// name that exists nowhere in the tree. The date the review happened is
// `verificationReviewedAt`: written by the admin decision
// (admin/verifications.ts:283), selected by the logged-in seller read, and
// already printed by the verification card one component away from this banner.
//
// Two cases, because the column is nullable and nothing backfills it: a seller
// who has a review date sees it, and a seller who has none gets no "Reviewed"
// line at all rather than a dash beside a word that claims a review happened.
// That is the treatment the card gives the same payload.
//
// The submission and review dates are different days on purpose, so a banner
// that reads the wrong date column cannot pass by printing some date.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard",
}));

// The banner is what this covers: the cards under it each fetch their own data
// and none of them reads the seller document.
jest.mock("apps/seller-ui/src/shared/components/dashboard/MetricsOverview", () => ({
  __esModule: true,
  MetricsOverview: () => <div data-testid="metrics-overview" />,
}));
jest.mock("apps/seller-ui/src/shared/components/dashboard/RevenueChart", () => ({
  __esModule: true,
  default: () => <div data-testid="revenue-chart" />,
}));
jest.mock("apps/seller-ui/src/shared/components/dashboard/RecentOrdersTable", () => ({
  __esModule: true,
  default: () => <div data-testid="recent-orders" />,
}));
jest.mock("apps/seller-ui/src/shared/components/dashboard/TopSellingProducts", () => ({
  __esModule: true,
  default: () => <div data-testid="top-products" />,
}));
jest.mock("apps/seller-ui/src/shared/components/verification/VerificationStatusCard", () => ({
  __esModule: true,
  default: () => <div data-testid="verification-card" />,
}));

import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { formatDay } from "@packages/utils/date";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import DashboardPage from "../../apps/seller-ui/src/app/(routes)/dashboard/page";

const http = axiosInstance as any;

const SUBMITTED = "2026-12-08T10:00:00.000Z";
const REVIEWED = "2026-12-10T09:30:00.000Z";

const serveSeller = (seller: Record<string, any>, unreadCount = 0) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/api/logged-in-seller")) {
      return Promise.resolve({ data: { success: true, seller } });
    }
    if (url.includes("get-seller-notifications")) {
      return Promise.resolve({
        data: { notifications: [], meta: { unreadCount } },
      });
    }
    return Promise.resolve({ data: {} });
  });
};

const verifiedSeller = (extra: Record<string, any> = {}) => ({
  id: "seller-1",
  name: "Zeyad Ali",
  email: "dght839@gmail.com",
  isVerified: true,
  verificationStatus: "Approved",
  verificationSubmittedAt: SUBMITTED,
  shop: { id: "shop-1", name: "Atelier" },
  ...extra,
});

const renderDashboard = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <DashboardPage />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  cleanup();
  localStorage.clear();
  http.get.mockReset();
});

describe("the verified banner's Reviewed date", () => {
  it("prints the date the review happened", async () => {
    serveSeller(verifiedSeller({ verificationReviewedAt: REVIEWED }));
    const { container } = renderDashboard();

    const label = await screen.findByText("Reviewed:");
    const value = label.nextElementSibling?.textContent;

    expect(value).toBe(formatDay(REVIEWED));
    // Not the submission date, and not a dash standing in for the date the
    // payload already carries.
    expect(value).not.toBe(formatDay(SUBMITTED));
    expect(value).not.toContain("—");
    expect(container.textContent).not.toContain("Reviewed: —");
  });

  it("says nothing about a review date when the seller has none", async () => {
    serveSeller(verifiedSeller());
    const { container } = renderDashboard();

    // The banner is up: it still prints the submission date and the badge.
    await screen.findByText("Submitted:");
    expect(container.textContent).toContain(formatDay(SUBMITTED));
    expect(container.textContent).toContain("Verified");

    // And it does not offer a Reviewed line it cannot fill.
    expect(screen.queryByText("Reviewed:")).toBeNull();
    expect(container.textContent).not.toContain("—");
  });
});

describe("the dashboard bell's unread badge", () => {
  // The third surface the badge cut changes, and the one it left unheld: the same pill, drawn by
  // this page's own bell rather than by the sidebar. It reads the count from the same endpoint, so
  // the case answers three and asks the pill for its sizing rule. Removing min-w-5 from
  // dashboard/page.tsx:305 reds it.
  it("sizes to its content on the bell too, with a floor instead of a fixed width", async () => {
    serveSeller(verifiedSeller(), 3);
    const { container } = renderDashboard();

    await screen.findByText("Submitted:");
    const badge = container.querySelector('[data-testid="dashboard-unread-badge"]') as HTMLElement;
    expect(badge).not.toBeNull();
    expect((badge.textContent || "").trim()).toBe("3");
    const tokens = badge.className.split(/\s+/);
    expect(tokens).toContain("min-w-5");
    expect(tokens).toContain("px-0.5");
    expect(tokens).toContain("h-5");
    expect(tokens).not.toContain("w-5");
  });
});

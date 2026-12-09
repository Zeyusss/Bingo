/**
 * @jest-environment jsdom
 */
// A payout the bank sent back (approved, then failed by an admin) used to print "The money is
// back in your available balance" on its row. A failed request only stops holding back the
// balance: nothing is credited, so available comes back whole only if nothing else took it down
// since, and a row keeps its text on every page load long after the figure above it has moved.
// The row now prints the reason and nothing about where the money is.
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

import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const failed = {
  id: "f1",
  requestedAt: "2026-12-08T09:15:00.000Z",
  amountMinor: 450000,
  currency: "EGP",
  status: "failed",
  methodMasked: "•••• 4417",
  decisionNote: null as string | null,
  settlementExpectation: "Instant",
  payRefusedAt: null,
};

type Wallet = { availableMinor: number; owedMinor?: number; heldMinor?: number };

const mount = async (rows: any[], wallet: Wallet) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            owedMinor: 0,
            heldMinor: 0,
            pendingRequestMinor: 0,
            refundReservedMinor: 0,
            withdrawalsOpen: true,
            ...wallet,
          },
        },
      });
    }
    if (url.includes("/seller/payout-destinations")) {
      return Promise.resolve({
        data: {
          success: true,
          destinations: [{ id: "d1", type: "wallet", masked: "•••• 4417", isDefault: true, archivedAt: null }],
        },
      });
    }
    if (url.includes("/seller/withdrawals")) {
      return Promise.resolve({ data: { success: true, withdrawals: rows } });
    }
    return Promise.resolve({ data: { success: true } });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(utils.container.textContent).toContain("Payout failed"));
  return utils;
};

// Any wording that tells the seller where the money is.
const CLAIM = /money is\s+back|back in your available balance/i;

afterEach(cleanup);

describe("the seller's row for a payout the bank sent back", () => {
  it("prints the reason and no claim about the money when the balance came back whole", async () => {
    const { container } = await mount([{ ...failed, decisionNote: "The wallet was closed." }], {
      availableMinor: 450000,
    });
    expect(container.textContent).toContain("The wallet was closed.");
    expect(container.textContent).not.toMatch(CLAIM);
  });

  it("makes no claim when the balance was reduced after the payout failed", async () => {
    // A refund or chargeback took the balance down: the seller is short, and the card above
    // the row says so. The row must not say the opposite.
    const { container } = await mount([{ ...failed, decisionNote: "The wallet was closed." }], {
      availableMinor: 0,
      owedMinor: 30000,
    });
    expect(container.textContent).toContain("You are");
    expect(container.textContent).toContain("short");
    expect(container.textContent).toContain("The wallet was closed.");
    expect(container.textContent).not.toMatch(CLAIM);
  });

  it("falls back to the bank's own words with no note, still with no claim", async () => {
    const { container } = await mount([failed], { availableMinor: 120000 });
    expect(container.textContent).toContain("The bank sent the transfer back.");
    expect(container.textContent).not.toMatch(CLAIM);
  });
});

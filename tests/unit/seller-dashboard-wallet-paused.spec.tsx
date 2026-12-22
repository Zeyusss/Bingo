/**
 * @jest-environment jsdom
 */
// The seller dashboard's available-figure arm decided its waiting state with `wallet.isLoading`,
// which is `isPending && isFetching` in this React Query version - false for a paused read. So a
// read that had not started printed the "unreadable" sentence over a balance nobody had asked for
// yet, and the arm was right only when the payload happened to carry no figure: correct by its
// data rather than by its guard.
//
// One drive: the paused read. The failed drive is NOT driven here and the body says why - the page
// replaces itself with a full-page error card when a read fails, so the card under test never mounts,
// and reaching it needs a fabricated stats payload for the metrics section. Filed as the takedown
// row rather than covered here. jsdom never pauses a fetch on its own, so the state is
// forced through react-query's own online manager, the way the orders cases do it.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard",
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));

// The revenue chart pulls @nivo/line, which ships ESM this jest config cannot transform; it is not
// what this case is about, so it is stubbed to nothing.
jest.mock("../../apps/seller-ui/src/shared/components/dashboard/RevenueChart", () => ({
  __esModule: true,
  default: () => null,
  RevenueChart: () => null,
}));

import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import sellerHttp from "apps/seller-ui/src/utils/axiosInstance";
import DashboardPage from "../../apps/seller-ui/src/app/(routes)/dashboard/page";

const seller = sellerHttp as any;

const renderWith = (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  return { ...view, client };
};

// The page's stats read goes through the global `fetch`, which jsdom does not define - and the
// metrics section answers that failure by replacing the whole block, so the wallet card never
// mounted and the arm under test was never asked. Found by printing what the page rendered rather
// than by loosening the assertion: it said "Failed to load metrics / fetch is not defined".
const statsFetch = jest.fn(async () => ({ ok: true, json: async () => ({}) })) as any;
(globalThis as any).fetch = statsFetch;

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  jest.clearAllMocks();
});

it("waits, rather than calling the balance unreadable, while the read is paused", async () => {
  onlineManager.setOnline(false);
  seller.get.mockImplementation((url: string) =>
    String(url).includes("/seller/wallet")
      ? new Promise(() => {})
      : Promise.resolve({ data: { seller: { id: "s1" } } })
  );

  renderWith(<DashboardPage />);

  // The card says it is reading, which is the sentence a paused read earns.
  await waitFor(() => expect(screen.getByText(/Reading your wallet's balance/)).toBeTruthy());
  // And not the failure sentence, which is what the arm printed before this fix.
  expect(screen.queryByText(/could not be read just now/)).toBeNull();
});

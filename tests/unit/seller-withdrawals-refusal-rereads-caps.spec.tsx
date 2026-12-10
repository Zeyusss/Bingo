/**
 * @jest-environment jsdom
 */
// A refused withdrawal request leaves the page stating a ceiling the server has just refused.
//
// The sentence under the amount field is computed from the balance and from what is left of the
// recipient wallet's caps, and both are read once, when the page loads: the seller app's query
// client turns refetch-on-focus and refetch-on-mount off, so nothing else brings them back. The
// caps are the number's rather than the shop's, so a second tab or another shop paying the same
// wallet moves them while this page sits open. The request is then refused with the server's
// sentence in a toast, and the field goes on offering the old ceiling: the same amount can be
// sent again and refused again. A refusal is the one moment the page learns its figures are
// stale, so that is when it reads them again.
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
import { render, waitFor, cleanup, screen, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "react-hot-toast";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const vodafone = (remainingTodayMinor: number) => ({
  id: "dest-vodafone",
  type: "vodafone",
  masked: "•••• 4750",
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  remainingTodayMinor,
  remainingThisMonthMinor: 5_000_000,
  capability: { state: "live", payable: true, reason: null },
  settlement: { known: true, promise: { kind: "instant", label: "Arrives immediately" } },
});

const SERVER_SENTENCE = "That is more than this wallet can take today.";

// The page loads with 400.00 of today's cap left; by the time the request is refused another
// shop has used it, and the destinations list answers with 50.00 left.
let capsRead = 0;
const serve = () => {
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
    if (url.includes("/payout-destinations")) {
      capsRead += 1;
      return Promise.resolve({
        data: {
          success: true,
          destinations: [vodafone(capsRead === 1 ? 40000 : 5000)],
          rails: [],
          coolingMinutes: 1440,
        },
      });
    }
    return Promise.resolve({ data: { success: true, withdrawals: [] } });
  });
  http.post.mockRejectedValue({ response: { status: 400, data: { message: SERVER_SENTENCE } } });
};

const renderPage = () => {
  // The same switches the seller app's own client sets (utils/queryConfig.ts defaultOptions).
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnMount: false } },
  });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

// The line under the amount field: the label's last span, whichever sentence it is saying.
const underField = () => {
  const label = screen.getByText("How much").closest("label");
  const spans = label ? Array.from(label.querySelectorAll(":scope > span")) : [];
  return (spans[spans.length - 1]?.textContent ?? "").replace(/\s+/g, " ").trim();
};

beforeEach(() => {
  capsRead = 0;
});
afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("reads the caps and the balance again when the server refuses a request", async () => {
  serve();
  renderPage();

  await waitFor(() => expect(underField()).toMatch(/400\.00 EGP/));
  const stale = underField();

  fireEvent.change(screen.getByPlaceholderText(/0\.00|amount/i), { target: { value: "300" } });
  fireEvent.click(screen.getByRole("button", { name: /request withdrawal/i }));

  // The refusal reaches the seller in the server's own words, as before.
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SERVER_SENTENCE));

  // And the page has asked again: the destinations list, which carries the room left on the
  // wallet's caps, and the wallet, which carries the balance. The sentence under the field now
  // states the figure the server just enforced rather than the one it loaded with.
  await waitFor(() => expect(capsRead).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(underField()).toMatch(/50\.00 EGP/));
  expect(underField()).not.toBe(stale);
  const walletReads = http.get.mock.calls.filter(([u]: [string]) => String(u).includes("/seller/wallet"));
  expect(walletReads.length).toBeGreaterThanOrEqual(2);
});

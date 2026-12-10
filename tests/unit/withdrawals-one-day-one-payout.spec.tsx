/**
 * @jest-environment jsdom
 */
// One payout, one day. The movements card read the day off the stored string; the paid line
// beside it went through the reader's zone, so a payout stored at 23:30 UTC read as the 6th in
// the table and the 5th in the card - two dates for one event on one screen.
//
// What it pinned was the stored day: it asserted "5 Dec 2026" twice and refused "6 Dec 2026",
// because after #1064 both cells read the string's first ten characters and the two agreed on
// the UTC day. They were agreeing on the wrong day - 23:30 UTC on the 5th is 01:30 on the 6th
// in Africa/Cairo, and a money date is the shop's day - so the case now asserts the day both
// cells have to agree on, which is the 6th. Agreement on the right day is the property worth
// guarding, so it is asserted first and the day second.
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
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// 23:30 UTC on the 5th is 01:30 on the 6th in Africa/Cairo, so the shop's day is the 6th.
const settledAt = "2026-12-05T23:30:00.000Z";

const serve = () => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            pendingRequestMinor: 0,
            availableMinor: 0,
            owedMinor: 0,
            withdrawalsOpen: true,
          },
          statement: [
            {
              at: settledAt,
              type: "withdrawal_paid",
              direction: "debit",
              amountMinor: 25000,
              availableAt: null,
              memo: "Vodafone Cash 0106",
            },
          ],
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [] } });
    }
    return Promise.resolve({
      data: {
        withdrawals: [
          {
            id: "w1",
            amountMinor: 25000,
            currency: "EGP",
            status: "paid",
            methodMasked: "0106 **** 4750",
            requestedAt: "2026-12-01T09:00:00.000Z",
            settledAt,
            payoutReference: "PAY-9F31A2",
          },
        ],
      },
    });
  });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("reads the payout day the same way in the card and in the requests table", async () => {
  serve();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );

  await waitFor(() => expect(container.textContent).toContain("PAY-9F31A2"));

  const text = container.textContent ?? "";
  // The card's row and the table's paid line both say the 6th, the shop's day for 23:30 UTC.
  expect(text.match(/6 Dec 2026/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  expect(text).not.toContain("5 Dec 2026");
  // The line starts at the date, because the pill above it already says "Paid".
  expect(text).not.toContain("Paid 6 Dec");
});

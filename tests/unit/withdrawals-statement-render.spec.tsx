/**
 * @jest-environment jsdom
 */
// The rows behind the figures, rendered. `getSellerWallet` has been sending `statement` all
// along and nothing drew it, so a seller could read two numbers and check neither.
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
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage, { statementDirectionOf } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (wallet: Record<string, any>) => {
  // The endpoint's own shape: `statement` is a sibling of `wallet` in the body, which is
  // exactly what the screen used to throw away.
  const { statement, ...figures } = wallet;
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            pendingRequestMinor: 0,
            withdrawalsOpen: false,
            ...figures,
          },
          ...(statement === undefined ? {} : { statement }),
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations: [] } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const statement = [
  {
    at: "2026-12-14T09:00:00.000Z",
    type: "sale_earning",
    direction: "credit",
    amountMinor: 45000,
    availableAt: "2099-12-21T00:00:00.000Z",
    memo: null,
    orderId: "order_1",
  },
  {
    at: "2026-12-12T09:00:00.000Z",
    type: "sale_reversal",
    direction: "debit",
    amountMinor: 18000,
    availableAt: null,
    memo: "Buyer returned the item",
    orderId: "order_1",
  },
  {
    at: "2026-12-01T09:00:00.000Z",
    type: "withdrawal_paid",
    direction: "debit",
    amountMinor: 10000,
    availableAt: null,
    memo: "Vodafone Cash 0106",
    orderId: null,
  },
];

it("lists the movements behind the figures, signed and dated", async () => {
  serve({ availableMinor: 17000, owedMinor: 0, statement });

  renderPage();

  await waitFor(() => expect(screen.getByText("Order earned")).toBeTruthy());
  expect(screen.getByText("Refund taken back")).toBeTruthy();
  expect(screen.getByText("Paid out to you")).toBeTruthy();
  // A credit reads as a plus, a debit as a minus, and the day comes off the stored string.
  expect(screen.getByText("+450.00 EGP")).toBeTruthy();
  expect(screen.getByText("-180.00 EGP")).toBeTruthy();
  expect(screen.getByText("-100.00 EGP")).toBeTruthy();
  expect(screen.getByText(/14 Dec 2026/)).toBeTruthy();
  // The two explanations a row can carry: the memo the ledger wrote, or when money lands.
  expect(screen.getByText(/Buyer returned the item/)).toBeTruthy();
  expect(screen.getByText(/Vodafone Cash 0106/)).toBeTruthy();
  expect(screen.getByText(/Available from 21 Dec 2099/)).toBeTruthy();
  // The figures above are untouched by the list.
  expect(screen.getByText("170.00 EGP")).toBeTruthy();
});

it("says nothing has moved when the wallet has no rows", async () => {
  serve({ availableMinor: 0, owedMinor: 0, statement: [] });

  renderPage();

  // One 0.00, not two: the waiting card no longer prints a figure for a wait nothing is in
  // (row 1220), so the headline is the only zero on the page and the card says what is true.
  await waitFor(() => expect(screen.getByText("0.00 EGP")).toBeTruthy());
  expect(screen.getAllByText("0.00 EGP").length).toBe(1);
  expect(screen.getByText(/Nothing of yours is waiting on us/)).toBeTruthy();
  expect(screen.getByText(/Nothing has moved yet/)).toBeTruthy();
});

it("does not break on a response that carries no statement at all", async () => {
  serve({ availableMinor: 0, owedMinor: 0 });

  renderPage();

  // One 0.00, not two: the waiting card no longer prints a figure for a wait nothing is in
  // (row 1220), so the headline is the only zero on the page and the card says what is true.
  await waitFor(() => expect(screen.getByText("0.00 EGP")).toBeTruthy());
  expect(screen.getAllByText("0.00 EGP").length).toBe(1);
  expect(screen.getByText(/Nothing of yours is waiting on us/)).toBeTruthy();
  expect(screen.getByText(/Nothing has moved yet/)).toBeTruthy();
});

// Row 1144. The direction column has no closed set in the schema, and the old test read
// everything that was not exactly "debit" as a credit - so a row it did not understand was
// signed with a plus and painted in the credit green. The screen now says it does not know:
// no sign, and an ink that is neither the credit green nor the debit's full-strength grey.
it("does not sign or colour a movement whose direction it cannot read", async () => {
  serve({
    availableMinor: 0,
    owedMinor: 0,
    statement: [
      { at: "2026-12-14T09:00:00.000Z", type: "sale_earning", direction: "credit", amountMinor: 45000, memo: null, orderId: "order_1" },
      { at: "2026-12-12T09:00:00.000Z", type: "sale_reversal", direction: "debit", amountMinor: 18000, memo: null, orderId: "order_1" },
      // Three shapes that are not a direction the writer can produce: a capitalised one, a
      // padded one, and one from some other vocabulary.
      { at: "2026-12-11T09:00:00.000Z", type: "sale_reversal", direction: "Debit", amountMinor: 1200, memo: null, orderId: "order_1" },
      { at: "2026-12-10T09:00:00.000Z", type: "sale_reversal", direction: " debit ", amountMinor: 1300, memo: null, orderId: "order_1" },
      { at: "2026-12-09T09:00:00.000Z", type: "sale_reversal", direction: "transfer", amountMinor: 1400, memo: null, orderId: "order_1" },
      { at: "2026-12-08T09:00:00.000Z", type: "sale_reversal", direction: null, amountMinor: 1500, memo: null, orderId: "order_1" },
    ],
  });

  renderPage();

  await waitFor(() => expect(screen.getByText("Order earned")).toBeTruthy());

  // The two directions the writer does produce keep their sign and their ink.
  const credit = screen.getByText("+450.00 EGP");
  const debit = screen.getByText("-180.00 EGP");
  expect(String(credit.className).split(/\s+/)).toContain("text-emerald-700");
  expect(String(debit.className).split(/\s+/)).toContain("text-gray-900");

  // Everything else is printed without a sign, and in neither of those inks.
  for (const amount of ["12.00 EGP", "13.00 EGP", "14.00 EGP", "15.00 EGP"]) {
    const row = screen.getByText(amount);
    expect(String(row.className).split(/\s+/)).toContain("text-gray-500");
    expect(row.className).not.toContain("text-emerald-700");
    expect(row.className).not.toContain("text-gray-900");
  }
  // The plus form of the same figure must not exist: a sign is a claim, not a default.
  expect(screen.queryByText("+12.00 EGP")).toBeNull();
});

it("reads only the two directions the ledger writer can produce", () => {
  expect(statementDirectionOf("credit")).toBe("credit");
  expect(statementDirectionOf("debit")).toBe("debit");
  for (const value of ["Debit", "CREDIT", " debit ", "", "transfer", null, undefined]) {
    expect(statementDirectionOf(value as any)).toBe("unknown");
  }
});

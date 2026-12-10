/**
 * @jest-environment jsdom
 */
// The row that says this screen lets a seller type an amount the route will refuse: an
// instant_bank destination has a 112.00 floor, and 100.00 used to leave the button live. This
// renders that exact fixture and reads the floor off the screen.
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
import { render, waitFor, cleanup, screen, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import Page from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = () => {
  http.get.mockImplementation(async (url: string) => {
    if (url.includes("seller/wallet")) {
      return {
        data: {
          availableMinor: 500000,
          owedMinor: 0,
          refundReservedMinor: 0,
          heldMinor: 0,
          awaitingDecisionMinor: 0,
          awaitingPaymentMinor: 0,
          currency: "EGP",
          withdrawalsOpen: true,
        },
      };
    }
    if (url.includes("payout-destinations")) {
      return {
        data: {
          destinations: [
            { id: "dst_ib", type: "instant_bank", masked: "•••• 9931", isDefault: true, verifiedStatus: "verified" },
          ],
        },
      };
    }
    if (url.includes("seller/withdrawals")) return { data: { withdrawals: [] } };
    return { data: {} };
  });
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("refuses 100.00 on an instant_bank destination whose floor is 112.00", async () => {
  serve();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { container } = render(
    React.createElement(QueryClientProvider, { client }, React.createElement(Page)),
  );
  await waitFor(() => expect(screen.getByText(/Ask for money/i)).toBeTruthy());

  const amount = container.querySelector('input[placeholder="0.00"]') as HTMLInputElement;
  expect(amount).toBeTruthy();
  fireEvent.change(amount, { target: { value: "100" } });

  const submit = screen.getByRole("button", { name: /request withdrawal/i }) as HTMLButtonElement;
  await waitFor(() => expect(container.textContent).toContain("112.00 EGP"));
  expect(submit.disabled).toBe(true);
});

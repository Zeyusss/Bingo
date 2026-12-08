/**
 * @jest-environment jsdom
 */
// The paid rows are their own query key, and react-query matches keys by equality rather than by
// prefix. Invalidating the waiting queue alone therefore left the paid list exactly as it was at
// page load, so an admin who recorded a payout and then pressed Paid read a list that still held
// the row just paid. Display only - nothing moves money - but the paid screen is the one this
// exists for, so a decision taken here refreshes it.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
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
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage, {
  settledLine,
} from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const paidRow = {
  id: "w9",
  status: "paid",
  settledMinor: 44500,
  settledAt: "2026-12-12T15:30:00.000Z",
  payoutReference: "TRX-8891",
};

const waitingRow = {
  id: "w1",
  shopId: "shop1",
  sellerId: "sel1",
  amountMinor: 45000,
  currency: "EGP",
  methodType: "vodafone",
  methodMasked: "0106 **** 4750",
  status: "approved",
  requestedAt: "2026-12-10T09:00:00.000Z",
  shopName: "Nour Crafts",
  sellerName: "Nour",
  availableMinor: 12000,
  owedMinor: 0,
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const spy = jest.spyOn(client, "invalidateQueries");
  render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
  return spy;
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("refreshes the paid list when a payout is recorded from this screen", async () => {
  http.get.mockImplementation((url: string) =>
    Promise.resolve({
      data: {
        success: true,
        scope: String(url).includes("status=paid") ? "paid" : "waiting",
        withdrawals: String(url).includes("status=paid") ? [] : [waitingRow],
      },
    }),
  );
  http.post.mockResolvedValue({ data: { success: true } });

  const invalidated = renderPage();

  fireEvent.click(await screen.findByText(/Mark paid/i));
  fireEvent.click(await screen.findByText(/I checked this account/i));
  await waitFor(() => expect(http.post).toHaveBeenCalledWith(expect.stringContaining("/verify-account")));
  // The account check invalidates the paid list too, so the spy is cleared here: without this
  // the case passes on that call alone and would not notice the decide path losing its own.
  invalidated.mockClear();

  const settledInput = await screen.findByPlaceholderText("0.00");
  fireEvent.change(settledInput, { target: { value: "445.00" } });
  const inputs = Array.from(document.querySelectorAll("input"));
  const referenceInput = inputs.find((el) => el.getAttribute("placeholder") === null && el.type !== "checkbox");
  fireEvent.change(referenceInput as HTMLInputElement, { target: { value: "TRX-8891" } });

  fireEvent.click(await screen.findByText(/^Record$/));

  await waitFor(() =>
    expect(http.post).toHaveBeenCalledWith(expect.stringContaining("/decide"), expect.anything()),
  );
  // The waiting queue is refreshed as it always was, and the paid list with it. Without the
  // second call the paid rows stay as they were when the page loaded.
  await waitFor(() =>
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["admin-withdrawal-queue"] }),
  );
  expect(invalidated).toHaveBeenCalledWith({ queryKey: ["admin-withdrawal-paid-queue"] });
});

it("drops the date clause for a row paid before the settled time was recorded", () => {
  // No date to print: the line says what left and under which reference, and leaves the date
  // clause out rather than printing the word "on" with nothing after it.
  const line = settledLine({ ...paidRow, settledAt: null } as any);
  expect(line).toBe("settled 445.00 EGP \u00b7 ref TRX-8891");
  expect(line).not.toMatch(/\bon\b/);
});

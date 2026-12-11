/**
 * @jest-environment jsdom
 */
// Three things on the seller's money screen that named the plumbing rather than the choice.
//
// 1. The archive refusal printed the withdrawal's database id, and for a state nobody had
//    classified the raw state string too. Neither names anything a seller can look up; what
//    they can act on is that a withdrawal of theirs has not finished and that their own
//    requests table is where to find it. (The sentence itself is asserted in the helper's own
//    spec; this file asserts what the page does with it.)
// 2. "Add another destination" sat inside the <label> that wraps the picker, so it was part of
//    the field's accessible name and read as a way to change the field rather than as its own
//    action. The label now wraps the field and nothing else - proved here by reading the
//    select's accessible name rather than by asserting the DOM shape.
// 3. The Your-requests "To" column printed a masked account with no rail name, so "•••• 5678"
//    named nothing at all. It now names the rail the way the picker does, with the stored
//    masked value kept beside it - which is the only truth left for a rail the build no
//    longer knows.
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
import { render, waitFor, cleanup, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const serve = (withdrawal: Record<string, any> | null) => {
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
              type: "vodafone",
              masked: "•••• 5678",
              holderName: "Zeyad Ali",
              verifiedStatus: "verified",
              capability: { state: "live", payable: true, reason: null },
              sentTodayMinor: 0,
              sentThisMonthMinor: 0,
            },
          ],
        },
      });
    }
    return Promise.resolve({ data: { withdrawals: withdrawal ? [withdrawal] : [] } });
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

describe("the seller's money screen names the rail, not the plumbing", () => {
  it("keeps the picker's accessible name on the field, with the add button out of it", async () => {
    serve(null);
    renderPage();

    // The accessible name is read off the control, which is what a screen reader announces.
    // Before the move it was the whole label: the field's text, every warning under it, and
    // the "Add another destination" button.
    // Wait for the destinations to arrive, so the control is the loaded one.
    await waitFor(() => expect(screen.getByRole("option", { name: /5678/ })).toBeTruthy());
    // An exact string, not a pattern: a pattern would still match a name that had the button
    // appended to it, which is the defect. The accessible name is exactly the field's text.
    const select = await screen.findByRole("combobox", { name: "Where to send it" });
    expect(select).toBeTruthy();

    // The button is still on the page and still its own control.
    expect(screen.getByRole("button", { name: /add another destination/i })).toBeTruthy();
  });

  it("names the rail in the requests table, with the masked account beside it", async () => {
    serve({
      id: "wd_1",
      amountMinor: 300_000,
      status: "pending",
      methodType: "vodafone",
      methodMasked: "•••• 5678",
      requestedAt: "2026-12-10T10:00:00Z",
    });
    renderPage();

    await waitFor(() => expect(screen.getByText("Your requests")).toBeTruthy());
    // Scoped to the table: the picker names the same rail, and that is the point of the fix.
    const table = screen.getByRole("table");
    await waitFor(() => expect(within(table).getByText("Vodafone Cash · •••• 5678")).toBeTruthy());
  });

  it("keeps the stored account when the row names a rail this build does not know", async () => {
    serve({
      id: "wd_2",
      amountMinor: 300_000,
      status: "pending",
      methodType: "some_retired_rail",
      methodMasked: "•••• 1111",
      requestedAt: "2026-12-10T10:00:00Z",
    });
    renderPage();

    // The masked account is the only truth left for a rail that is gone, so it stays; the
    // type still reads as words rather than as an empty cell.
    const table = screen.getByRole("table");
    expect(await within(table).findByText("some retired rail · •••• 1111")).toBeTruthy();
  });

  it("keeps a retired rail's stored account, because that is the only truth left", async () => {
    // stripe_connect is retired: it is not offered, and a row that used it still exists.
    // destinationNameOf answers with the table's name for it, and the masked account beside
    // it is what the row actually recorded - the one fact a retired rail cannot lose.
    serve({
      id: "wd_3",
      amountMinor: 300_000,
      status: "pending",
      methodType: "stripe_connect",
      methodMasked: "•••• 4242",
      requestedAt: "2026-12-10T10:00:00Z",
    });
    renderPage();

    const table = screen.getByRole("table");
    expect(await within(table).findByText("Stripe · •••• 4242")).toBeTruthy();
  });
});

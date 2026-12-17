/**
 * @jest-environment jsdom
 */
// The archive confirmation belongs to the destination it names.
//
// The control holds its confirmation and any refusal in its own state, and the page used to
// render it in a fixed position, so the state belonged to the position rather than the row:
// open the confirmation on one destination, change the picker, and the panel stayed open
// naming the new one. Worse than cosmetic - a refusal about the first row's unfinished
// withdrawal rendered under the second row's name, and because the panel was still open, one
// click archived a destination the seller never opened it for.
//
// This is the page's wiring, so it is tested through the page rather than the component: a
// case that only opens and confirms on one destination can never see it.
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

jest.mock("apps/seller-ui/src/utils/reauth-prompt", () => ({
  __esModule: true,
  reauthWasDeclined: jest.fn(() => false),
}));

import React from "react";
import { fireEvent, render, waitFor, cleanup, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

const destination = (id: string, type: string, masked: string) => ({
  id,
  type,
  masked,
  holderName: "Zeyad Ali",
  verifiedStatus: "verified",
  capability: { state: "live", payable: true, reason: null },
  sentTodayMinor: 0,
  sentThisMonthMinor: 0,
});

const serve = () => {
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
            destination("dest-a", "payoneer", "•••• 1111"),
            destination("dest-b", "bank_card", "•••• 2222"),
          ],
        },
      });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)));
};

const picker = async () => {
  await waitFor(() => expect(screen.getByRole("option", { name: /1111/ })).toBeTruthy());
  return screen.getByRole("combobox") as HTMLSelectElement;
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

// The archive control's accessible name is "Archive " plus the rail it names, in both of its
// states: the trigger and the button that commits the archive carry the same string (#2738), so a
// destination name is copy and these cases match on the verb rather than on the rail. It is scoped
// to the row that holds the picker, so the retired block's own control cannot satisfy it.
const archiveTrigger = (select: HTMLSelectElement) => {
  const row = select.closest("div.mt-5.grid");
  if (!row) throw new Error("the picker's row is not where this spec expects it");
  return within(row as HTMLElement).findByRole("button", { name: /^archive /i });
};

// With both states carrying one name, the state is told apart by the panel's own dismiss control:
// "Keep it" exists only while a confirmation is open, and it is the button a seller presses to
// leave the panel. Counting archive-named buttons would not answer that question any more.
const confirmationOpen = () => screen.queryByRole("button", { name: /^keep it$/i }) !== null;

// The button that commits carries the rail without the mask, so its name is the trigger's name
// minus the " · mask" tail. This pattern takes the short one and leaves the trigger alone.
const archiveCommit = (select: HTMLSelectElement) => {
  const row = select.closest("div.mt-5.grid");
  if (!row) throw new Error("the picker's row is not where this spec expects it");
  return within(row as HTMLElement).findByRole("button", { name: /^archive [^·]+$/i });
};

describe("the archive confirmation follows the destination, not the position", () => {
  it("closes when the picker moves to another destination", async () => {
    serve();
    renderPage();
    const select = await picker();

    fireEvent.change(select, { target: { value: "dest-a" } });
    fireEvent.click(await archiveTrigger(select));
    expect(confirmationOpen()).toBe(true);

    fireEvent.change(select, { target: { value: "dest-b" } });

    // Closed, not carried over: the control is back and no confirmation is open on B.
    expect(await archiveTrigger(select)).toBeTruthy();
    expect(confirmationOpen()).toBe(false);
    expect(http.delete).not.toHaveBeenCalled();
  });

  it("does not render the first destination's refusal under the second one's name", async () => {
    serve();
    http.delete.mockRejectedValueOnce({
      response: { status: 409, data: { message: "This destination has a withdrawal that has not finished." } },
    });
    renderPage();
    const select = await picker();

    fireEvent.change(select, { target: { value: "dest-a" } });
    fireEvent.click(await archiveTrigger(select));
    // The second press is the panel's commit: the rail without the mask, which the anchored
    // pattern above tells apart from the trigger it replaced.
    fireEvent.click(await archiveCommit(select));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This destination has a withdrawal that has not finished.",
    );

    fireEvent.change(select, { target: { value: "dest-b" } });

    // The sentence was about A's unfinished withdrawal. Under B's name it would be a claim
    // about a destination that has none.
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.queryByText(/has not finished/)).toBeNull();
    expect(await archiveTrigger(select)).toBeTruthy();
  });
});

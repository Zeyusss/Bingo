/**
 * @jest-environment jsdom
 */
// The panel moves when the server answers, not when the button is clicked.
//
// Measured live: with `/seller/api/delete` held for 1500ms, the schedule-deletion modal was already
// gone at +200ms, +700ms and +1200ms - before any answer - and the refusal toast only appeared
// afterwards. So on a slow link the seller watches the panel vanish and sits on the base screen with
// nothing in its place, and a refusal has nowhere to land.
//
// Every case here HOLDS the response rather than asserting a fast path. A case that lets the promise
// settle cannot see this defect at all: it is invisible unless the answer is late, which is why the
// suite was green while the live stack was wrong.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));
jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("apps/seller-ui/src/utils/error-toast", () => ({
  toastErrorOnce: jest.fn(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/settings",
}));
// The seller record the screen reads. A scheduled deletion is what makes the restore panel
// reachable at all - the page gates its button on the seller's own `deletedAt` - so the restore
// case sets one rather than pretending the live stack can be walked into that state.
let mockSellerRecord: any = { id: "shop-1", name: "Nile Crafts" };
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({
  __esModule: true,
  default: () => ({ seller: mockSellerRecord, isLoading: false }),
}));

import React from "react";
import { render, screen, fireEvent, cleanup, waitFor, act, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { toastErrorOnce } from "apps/seller-ui/src/utils/error-toast";
import SettingsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/settings/page";

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SettingsPage)),
  );
};

// A promise the test decides when to settle, so "the answer has not come yet" is a state the case
// can sit in and look at rather than a race it hopes to win.
const held = () => {
  let settle: (fn: (value: any) => void) => void = () => {};
  const promise = new Promise((resolve, reject) => {
    settle = (fn) => fn({ resolve, reject });
  });
  return {
    promise,
    resolveWith: (value: any) => settle(({ resolve }) => resolve(value)),
    rejectWith: (error: any) => settle(({ reject }) => reject(error)),
  };
};

const openAndFill = () => {
  fireEvent.click(screen.getByRole("button", { name: "Delete Shop" }));
  const date = new Date();
  date.setDate(date.getDate() + 2);
  const iso = date.toISOString().split("T")[0];
  fireEvent.change(document.querySelector('input[type="date"]') as HTMLElement, {
    target: { value: iso },
  });
  fireEvent.change(screen.getByPlaceholderText("DELETE MY SHOP"), {
    target: { value: "DELETE MY SHOP" },
  });
  return iso;
};

const submit = () => fireEvent.click(screen.getByRole("button", { name: "Schedule Deletion" }));

// The panel itself, so a state asserted inside it cannot be satisfied by the Danger Zone's own
// button, which carries the same word while the same mutation is in flight.
const panel = () => screen.getByText("Schedule Shop Deletion").parentElement!.parentElement as HTMLElement;

const flush = () => act(async () => {});

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
  mockSellerRecord = { id: "shop-1", name: "Nile Crafts" };
});

it("keeps the panel open, and says it is working, while the answer is held", async () => {
  const answer = held();
  (axiosInstance.delete as jest.Mock).mockReturnValue(answer.promise);
  renderPage();
  openAndFill();
  submit();
  await flush();

  // The answer has not come - the promise is held - so everything below is a state the seller sits
  // in, not a race. `waitFor` cannot pass by the answer arriving: only this case settles it.
  await waitFor(() => expect(within(panel()).getByRole("button", { name: "Scheduling..." })).toBeTruthy());
  expect(screen.getByText("Schedule Shop Deletion")).toBeTruthy();
  // And nothing can be typed into or dismissed while the request is in flight: a second submit is
  // a second deletion request, and a close would take the panel away under its own answer.
  expect((within(panel()).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(panel()).getByPlaceholderText("DELETE MY SHOP") as HTMLInputElement).disabled).toBe(true);
  expect((within(panel()).getByDisplayValue(/^\d{4}-\d{2}-\d{2}$/) as HTMLInputElement).disabled).toBe(true);

  await act(async () => {
    answer.resolveWith({ data: { ok: true } });
  });
  await waitFor(() => expect(screen.queryByText("Schedule Shop Deletion")).toBeNull());
});

it("keeps the panel and the seller's typed words when the answer is a refusal", async () => {
  const answer = held();
  (axiosInstance.delete as jest.Mock).mockReturnValue(answer.promise);
  renderPage();
  openAndFill();
  submit();
  await flush();

  await act(async () => {
    answer.rejectWith({
      response: {
        status: 400,
        data: { message: "This shop still has open orders. Deliver or cancel them before deleting the shop." },
      },
    });
  });

  // The refusal lands in a panel that is still there to receive it, holding what the seller chose,
  // so they can read why and pick another date instead of starting again from a blank form.
  expect(screen.getByText("Schedule Shop Deletion")).toBeTruthy();
  expect((screen.getByPlaceholderText("DELETE MY SHOP") as HTMLInputElement).value).toBe("DELETE MY SHOP");
  expect((screen.getByRole("button", { name: "Schedule Deletion" }) as HTMLButtonElement).disabled).toBe(false);
  expect(toastErrorOnce).toHaveBeenCalled();
});

it("keeps the restore panel open, and says it is working, while the answer is held", async () => {
  // The restore panel is the same handshake with the same defect - `onConfirm(); onClose();` - and
  // it is reachable in jsdom even though it is not reachable on the live stack: the live blocker is
  // data (a scheduled deletion cannot exist while the shop has open orders, so the delete that
  // would create one is refused), while this panel renders from the seller record, not from orders.
  mockSellerRecord = { id: "shop-1", name: "Nile Crafts", deletedAt: "2027-01-05T00:00:00.000Z" };
  const answer = held();
  (axiosInstance.put as jest.Mock).mockReturnValue(answer.promise);
  renderPage();

  // Two buttons carry this word while the panel is open - the Danger Zone's and the panel's - and
  // the panel's is the later one. Cancel exists only inside the panel, so it is the unique handle.
  const restoreButtons = () => screen.getAllByRole("button", { name: "Restore Shop" });
  fireEvent.click(restoreButtons()[restoreButtons().length - 1]);
  fireEvent.change(screen.getByPlaceholderText("RESTORE MY SHOP"), {
    target: { value: "RESTORE MY SHOP" },
  });
  fireEvent.click(screen.getAllByRole("button", { name: "Restore Shop" }).slice(-1)[0]);
  await flush();

  await waitFor(() =>
    expect(screen.getAllByRole("button", { name: "Restoring..." }).length).toBeGreaterThanOrEqual(1),
  );
  expect(screen.getByText("Restore Your Shop")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByPlaceholderText("RESTORE MY SHOP") as HTMLInputElement).disabled).toBe(true);

  await act(async () => {
    answer.rejectWith({ response: { status: 403, data: { message: "Shop is not scheduled for deletion. Nothing to restore." } } });
  });

  // The refusal lands where the seller is looking, with the confirmation they typed still there.
  expect(screen.getByText("Restore Your Shop")).toBeTruthy();
  expect((screen.getByPlaceholderText("RESTORE MY SHOP") as HTMLInputElement).value).toBe("RESTORE MY SHOP");
  // The panel goes back to being usable once the answer lands: a refusal is not a dead end.
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false),
  );
  expect(toastErrorOnce).toHaveBeenCalled();
});

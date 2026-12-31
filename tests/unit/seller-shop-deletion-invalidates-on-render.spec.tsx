/**
 * @jest-environment jsdom
 */
// The shop deletion panel's mutations have to move the cached seller, and the text-level case
// beside this one (seller-shop-deletion-copy.spec.ts) can only read that from the source: it slices
// each `useMutation` block at its `onSuccess`/`onError` markers and matches the call. That is the
// right instrument for "the call is in the success path", and it is blind to everything a rendered
// page decides:
//
// - which handler a button is wired to. Swapping the two `onClick`s leaves every word of the source
//   the text case reads exactly where it was, and clicking "Restore Shop" then sends the DELETE.
// - whether the call happens after the server answered. A call that runs before the request, or on
//   a response the page never received, reads the same in the source.
//
// So this case renders the page and fires both controls, the way a seller does: schedule a deletion
// through the modal, then restore through the other one, and assert the seller query was invalidated
// once for each - through the real `useMutation`, on the client the page holds.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("apps/seller-ui/src/utils/error-toast", () => ({ toastErrorOnce: jest.fn() }));
// A deletion is scheduled, so the Restore control is live: the row disables it while the seller's
// own `deletedAt` is empty, and a case that rendered the disabled state would click nothing.
jest.mock("apps/seller-ui/src/hooks/useSeller", () => ({
  __esModule: true,
  default: () => ({
    seller: { id: "s1", deletedAt: "2027-01-10T00:00:00.000Z" },
    isLoading: false,
  }),
}));

import React from "react";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { toastErrorOnce } from "apps/seller-ui/src/utils/error-toast";
import { createQueryKey } from "apps/seller-ui/src/utils/queryConfig";
import SettingsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/settings/page";

const http = axiosInstance as any;
const errorToast = toastErrorOnce as unknown as jest.Mock;

// A date per case, so a call left behind by another case cannot satisfy this one's assertion: the
// argument is part of what the case reads, not just the count.
const futureDate = (daysFromNow: number) => {
  const date = new Date();
  date.setDate(date.getDate() + daysFromNow);
  return date.toISOString().slice(0, 10);
};

const renderPage = (order: string[] = []) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidate = jest.spyOn(client, "invalidateQueries");
  // Recorded so the ordering can be read: the point of the success path is that the cache moves
  // after the server answered, and a call made before the request reads identically in the source.
  invalidate.mockImplementation(() => {
    order.push("invalidate");
    return Promise.resolve();
  });
  render(
    React.createElement(QueryClientProvider, { client }, React.createElement(SettingsPage)),
  );
  return invalidate;
};

// The row's own controls. `Delete Shop` is the one that opens the deletion modal; `Restore Shop`
// opens the restore one and is the same words as the modal's own confirm button, so the modal's is
// taken as the last of the two once it is open.
const rowButton = (text: string) =>
  screen.getAllByText(text).find((el) => el.tagName === "BUTTON" || el.closest("button"))!;

const clickButton = (element: HTMLElement) => {
  const button = element.tagName === "BUTTON" ? element : element.closest("button")!;
  fireEvent.click(button);
};

// `http` is the module-level object from the `jest.mock` factory and jest.unit.config.js sets no
// `clearMocks`, so its call records survive from one case to the next: without this, the second
// case's `toHaveBeenCalledTimes(1)` sees the first case's call as well. Cleared here rather than
// loosened there - a delta assertion would pass while `onError` did nothing at all, which is the one
// thing the second case exists to rule out.
beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(cleanup);

it("invalidates the seller query once for a scheduled deletion and once for a restore, on a rendered page", async () => {
  const order: string[] = [];
  http.delete.mockImplementation(async () => {
    order.push("delete request");
    return { data: { success: true } };
  });
  http.put.mockImplementation(async () => {
    order.push("restore request");
    return { data: { success: true } };
  });
  const invalidate = renderPage(order);

  // 1. Schedule a deletion, the way the seller does: the row's button opens the modal, a future
  // date and the typed confirmation enable its own button.
  clickButton(rowButton("Delete Shop"));
  const date = futureDate(30);
  fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: date } });
  fireEvent.change(screen.getByPlaceholderText("DELETE MY SHOP"), {
    target: { value: "DELETE MY SHOP" },
  });
  clickButton(screen.getByText("Schedule Deletion"));

  await waitFor(() => expect(http.delete).toHaveBeenCalledTimes(1));
  expect(http.delete.mock.calls[0][0]).toBe("/seller/api/delete");
  expect(http.delete.mock.calls[0][1]).toEqual({ data: { deletionDate: date } });
  // The call the row is about: the cached seller moves, on the key the hook reads, and only after
  // the request answered.
  await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
  expect(invalidate.mock.calls[0][0]).toEqual({ queryKey: createQueryKey("seller") });
  // After the answer, not before it: an invalidation fired on the way in would move the panel on a
  // request that may still be refused.
  expect(order).toEqual(["delete request", "invalidate"]);

  // 2. Restore, through the other control and the other modal.
  clickButton(rowButton("Restore Shop"));
  fireEvent.change(screen.getByPlaceholderText("RESTORE MY SHOP"), {
    target: { value: "RESTORE MY SHOP" },
  });
  const confirmRestore = screen
    .getAllByText("Restore Shop")
    .map((el) => (el.tagName === "BUTTON" ? el : el.closest("button")))
    .filter(Boolean)
    .pop()!;
  fireEvent.click(confirmRestore);

  await waitFor(() => expect(http.put).toHaveBeenCalledTimes(1));
  expect(http.put.mock.calls[0][0]).toBe("/seller/api/restore");
  // A second invalidation, from the restore's own success path: the panel behind the modal would
  // otherwise keep offering to cancel a deletion that no longer exists.
  await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
  expect(invalidate.mock.calls[1][0]).toEqual({ queryKey: createQueryKey("seller") });
  expect(order).toEqual(["delete request", "invalidate", "restore request", "invalidate"]);
});

it("does not invalidate the seller query when the request fails", async () => {
  http.delete.mockRejectedValue(new Error("403"));
  const invalidate = renderPage();

  clickButton(rowButton("Delete Shop"));
  // A date this case alone uses, so a call left behind by the case above cannot satisfy the
  // assertion below even if the count did not catch it.
  const date = futureDate(60);
  fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: date } });
  fireEvent.change(screen.getByPlaceholderText("DELETE MY SHOP"), {
    target: { value: "DELETE MY SHOP" },
  });
  // Read before this case sends anything: with nothing cleared between cases this assertion is what
  // reds, because the case above has already called the mock once. That is the defect the first
  // version of this file had - it passed on a call it did not make - and it is why the count below
  // now means "this case's own request went out" rather than "some request went out".
  expect(http.delete).not.toHaveBeenCalled();
  clickButton(screen.getByText("Schedule Deletion"));

  await waitFor(() => expect(http.delete).toHaveBeenCalledTimes(1));
  expect(http.delete.mock.calls[0][1]).toEqual({ data: { deletionDate: date } });
  // The failure handler ran - this is what makes the case about failure handling rather than about a
  // request that never happened. `toastErrorOnce` is the mutation's own `onError`, so an empty
  // `onError` reds here even though the cache assertion below would still pass.
  await waitFor(() =>
    expect(errorToast).toHaveBeenCalledWith(expect.any(Error), "Failed to schedule shop deletion"),
  );
  expect(errorToast.mock.calls[0][0].message).toBe("403");
  // And the failure path leaves the cache alone: moving the query on a refusal would tell the panel a
  // deletion exists that the server just said does not.
  expect(invalidate).not.toHaveBeenCalled();
});

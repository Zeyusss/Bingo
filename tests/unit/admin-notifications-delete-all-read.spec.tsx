/**
 * @jest-environment jsdom
 */
// "Delete All Read" deletes every read notification on every admin account, with no undo, and
// it used to fire on the first click with nothing asked. The screen's own filtered list could
// say there was nothing to delete while the server's Read tile said two, so the count in the
// confirmation comes from the server and the empty block speaks for the page, not the account.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import NotificationsPage from "../../apps/admin-ui/src/app/dashboard/notifications/page";

const http = axiosInstance as any;

const unreadRow = (id: string) => ({
  id,
  title: `title ${id}`,
  message: `message ${id}`,
  status: "Unread",
  redirect_link: null,
  createdAt: "2026-11-19T09:00:00Z",
  creatorId: "system",
});

// A page of ten unread rows beside counters that say two are read: the frames this row was
// filed on. Nothing in the list is a row the button would delete, and the server says the
// delete has two rows to take. `readCount` is the server's own count of status "Read" rows,
// which is why these fixtures make it disagree with `total - unread` on purpose.
const page = (total: number, unread: number, read: number, extra: any[] = []) => ({
  success: true,
  data: [...extra, ...Array.from({ length: 10 }, (_, i) => unreadRow(`n${i + 1}`))],
  meta: { totalNotifications: total, currentPage: 1, totalPages: 5, unreadCount: unread, readCount: read },
});

const renderPage = async (total: number, unread: number, read: number, extra: any[] = []) => {
  http.get.mockResolvedValue({ data: page(total, unread, read, extra) });
  http.delete.mockResolvedValue({ data: { success: true } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    React.createElement(QueryClientProvider, { client }, React.createElement(NotificationsPage)),
  );
  // The header and its buttons render before the query answers, so waiting on the button
  // alone would click a screen whose counters are still the zero fallback.
  await waitFor(() => expect(screen.getByText("message n1")).toBeTruthy());
  return utils;
};

const button = () => screen.getByText("Delete All Read").closest("button") as HTMLButtonElement;

// A tile's own text, so a number can be checked against the label it belongs to rather than
// against whatever else on the page happens to print the same digits.
const tile = (label: string) =>
  screen.getAllByText(label).find((el) => el.tagName === "P")?.parentElement?.textContent ?? "";

let confirmSpy: jest.SpyInstance;

beforeEach(() => {
  confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  confirmSpy.mockRestore();
  jest.clearAllMocks();
});

it("asks before it deletes, and names the server's Read count rather than the page's", async () => {
  // 45 total, 42 unread, and a row holding "Seen": `total - unread` would say three, the
  // delete takes two, and the sentence has to say two.
  await renderPage(45, 42, 2, [{ ...unreadRow("seen-1"), status: "Seen" }]);

  // The Read tile shows the same number, so the screen and the sentence cannot disagree.
  expect(tile("Read")).toBe("Read2");
  fireEvent.click(button());
  expect(confirmSpy).toHaveBeenCalledTimes(1);
  const asked = String(confirmSpy.mock.calls[0][0]);
  expect(asked).toContain("2 read notifications");
  // "across all admin accounts", not "for every admin": the route deletes one set of rows
  // spanning the accounts, and "for every admin" read as that many per account.
  expect(asked).toContain("across all admin accounts");
  expect(asked).not.toContain("for every admin");
  expect(asked).toContain("cannot be undone");
  // Declined: nothing is sent. The mutation runs on a later turn than the click, so "not
  // called" only means anything after giving it one.
  await new Promise((r) => setTimeout(r, 0));
  expect(http.delete).not.toHaveBeenCalled();

  confirmSpy.mockReturnValue(true);
  fireEvent.click(button());
  await waitFor(() => expect(http.delete).toHaveBeenCalledTimes(1));
  expect(http.delete).toHaveBeenCalledWith("/admin/api/notifications/delete-all-read");
});

it("treats an unavailable confirmation as a refusal", async () => {
  // A context that suppresses dialogs answers undefined rather than true, and the guard has to
  // read that as "no". If it did not, the delete would run with no confirmation at all - the
  // state this cut exists to remove.
  confirmSpy.mockReturnValue(undefined);
  await renderPage(45, 43, 2);

  fireEvent.click(button());
  await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
  // The mutation runs on a later turn than the click: without giving it one, "not called"
  // would be true even for a handler that went ahead and deleted.
  await new Promise((r) => setTimeout(r, 0));
  expect(http.delete).not.toHaveBeenCalled();
});

it("does not offer the delete when the server says nothing is read", async () => {
  // The list's own arithmetic would say two rows are read; the server's count says none, and
  // the server is what the delete runs against.
  await renderPage(45, 43, 0);

  expect(button().disabled).toBe(true);
  fireEvent.click(button());
  expect(confirmSpy).not.toHaveBeenCalled();
});

it("speaks for the filter it is showing instead of claiming the account is clear", async () => {
  await renderPage(20, 20, 0);

  fireEvent.change(screen.getByRole("combobox"), { target: { value: "Read" } });

  // The tiles say the account holds twenty rows and none of them is read, so the block may not
  // say the account is empty - and the heading may not either: "No notifications found" above
  // "No read notifications on this page." contradicted the counters in the same frame.
  expect(tile("Total Notifications")).toBe("Total Notifications20");
  expect(tile("Read")).toBe("Read0");
  expect(screen.getByText("No read notifications on this page")).toBeTruthy();
  expect(screen.getByText(/Read tile above counts every page/)).toBeTruthy();
  expect(screen.queryByText(/No notifications found/)).toBeNull();
  expect(screen.queryByText(/all caught up/i)).toBeNull();
});

it("names the search when a term is what emptied the page", async () => {
  await renderPage(10, 7, 3);

  fireEvent.change(screen.getByPlaceholderText("Search notifications..."), {
    target: { value: "nothing matches this" },
  });

  expect(tile("Total Notifications")).toBe("Total Notifications10");
  expect(tile("Read")).toBe("Read3");
  expect(screen.getByText("No notifications match your search")).toBeTruthy();
  expect(screen.queryByText(/No notifications found/)).toBeNull();
  expect(screen.queryByText(/all caught up/i)).toBeNull();
});

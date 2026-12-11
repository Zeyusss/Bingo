/**
 * @jest-environment jsdom
 */
// The bell prints a count only when a read answered with one.
//
// Measured on master first: a 200 whose body carries no `meta` dropped the badge
// (`badge=null` after a good load of 3), because the count was
// `unreadData?.meta?.unreadCount || 0` - a poll that succeeded and said nothing printed zero,
// which is the same picture as an empty inbox in the one place a buyer looks.
//
// Two cases, and each pins a different half of the fix:
//  - a no-meta 200 keeps the last answered count rather than dropping the badge;
//  - a real zero IS an answer: it clears the badge, and a later no-meta 200 does not
//    resurrect the previous number. That second half is what a truthiness check would break,
//    so it is asserted through a no-meta read after the zero rather than on the zero alone.
import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => <a href="#" {...rest}>{children}</a>,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => getMock(...a), patch: jest.fn(), post: jest.fn() },
}));

import NotificationDropdown from "../../apps/user-ui/src/shared/components/notifications/NotificationDropdown";

const badge = () => {
  const el = document.querySelector(".bg-red-500");
  return el ? (el.textContent || "").trim() : null;
};

const mount = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  render(
    <QueryClientProvider client={client}>
      <NotificationDropdown />
    </QueryClientProvider>,
  );
  return client;
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("keeps the last answered count when a 200 carries no meta", async () => {
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 3 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(badge()).toBe("3"));

  // The poll succeeded and the body said nothing about a count. That is not an answer, so it
  // must not be turned into one - and it must not erase the answer the last poll gave.
  getMock.mockResolvedValueOnce({ data: { data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await new Promise((r) => setTimeout(r, 50));

  expect(badge()).toBe("3");
});

it("treats a real zero as an answer, and does not resurrect the old count afterwards", async () => {
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 3 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(badge()).toBe("3"));

  // The buyer read everything: zero is a fact about the inbox, not an absence of one.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 0 }, data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(badge()).toBeNull();

  // And a read that answers nothing after that keeps the zero, not the three. This is the
  // half a truthiness check breaks: `if (count) remember(count)` skips the zero, and the old
  // three comes back over an inbox the buyer has already emptied.
  getMock.mockResolvedValueOnce({ data: { data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(badge()).toBeNull();
});

it("prints no badge before any read has answered", async () => {
  // Accepted behaviour, pinned so nobody re-files it: with no answered count there is nothing
  // truthful to print, and a badge is a count of unread things rather than a health indicator.
  getMock.mockRejectedValue(new Error("500 from the poll"));
  mount();
  await waitFor(() => expect(getMock).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 50));
  expect(badge()).toBeNull();
});

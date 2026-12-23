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
import { render, waitFor, cleanup, screen, fireEvent } from "@testing-library/react";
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

// Three halves of one fact, each for a different reader, and all three are read here:
//  - the visible badge is what a sighted buyer sees;
//  - the description is what a reader hears on reaching the bell, so it carries the count whenever
//    there is one;
//  - the live region is the change, and it is deliberately empty on the first fill, because the
//    page is already showing what it would say.
// A label that drifts from the number is its own defect, so the cases assert the number and the
// words together rather than one standing in for the other.
const badgeText = () => {
  const el = document.querySelector('[data-testid="unread-badge"]');
  return el ? (el.textContent || "").trim() : null;
};
const described = () => {
  const el = document.querySelector('[data-testid="unread-description"]');
  return el ? (el.textContent || "").trim() : null;
};
const announced = () => {
  const el = screen.queryByRole("status");
  return el ? (el.textContent || "").trim() : "";
};
const badge = () => badgeText();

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
  expect(described()).toBe("3 unread notifications");

  // The poll succeeded and the body said nothing about a count. That is not an answer, so it
  // must not be turned into one - and it must not erase the answer the last poll gave.
  getMock.mockResolvedValueOnce({ data: { data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await new Promise((r) => setTimeout(r, 50));

  expect(badge()).toBe("3");
  expect(described()).toBe("3 unread notifications");
});

it("treats a real zero as an answer, and does not resurrect the old count afterwards", async () => {
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 3 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(badge()).toBe("3"));

  // The buyer read everything: zero is a fact about the inbox, not an absence of one.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 0 }, data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await waitFor(() => expect(badge()).toBeNull());
  expect(described()).toBeNull();
  // And the clearing is a change, so it is spoken. Waited for rather than slept on: this assertion
  // used to follow a fixed 50 ms and read the live region synchronously, which passes on an idle
  // runner and fails on a loaded one - measured at six concurrent runs of this file, four red.
  await waitFor(() => expect(announced()).toBe("No unread notifications"));

  // And a read that answers nothing after that keeps the zero, not the three. This is the
  // half a truthiness check breaks: `if (count) remember(count)` skips the zero, and the old
  // three comes back over an inbox the buyer has already emptied.
  getMock.mockResolvedValueOnce({ data: { data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(badge()).toBeNull();
});

it("says one unread notification in the singular, and keeps the badge's own number", async () => {
  // The label was built from one template, so a single unread item read "1 unread notifications".
  // A badge that is a sentence to a screen reader has to be a sentence, and the visible badge still
  // shows the bare number: the two say the same thing in the form each reader needs.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 1 }, data: [] } });
  mount();
  await waitFor(() => expect(badgeText()).toBe("1"));
  expect(described()).toBe("1 unread notification");
});

it("does not announce the first count, and announces every change after it", async () => {
  // A live region that fills on mount speaks over every navigation - the buyer already sees the
  // badge. So the first fill is silent, and a change is not.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 3 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(badgeText()).toBe("3"));
  expect(announced()).toBe("");

  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 4 }, data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await waitFor(() => expect(badgeText()).toBe("4"));
  // Same wait as the zero case: the live region is written by an effect, so it lands a render
  // after the badge does.
  await waitFor(() => expect(announced()).toBe("4 unread notifications"));

  // And a change back down is a change: one is not silent because it is smaller.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 1 }, data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  await waitFor(() => expect(announced()).toBe("1 unread notification"));
});

it("describes the count on the bell itself, so it can be asked for rather than only heard", async () => {
  // The count used to be announced on change and nowhere else: focus the bell and it read
  // "Notifications, button" with the number absent. aria-describedby points the control at the
  // description, and the description carries the count whenever there is one.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 3 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(badgeText()).toBe("3"));

  const bell = screen.getByRole("button", { name: "Notifications" });
  const describedBy = bell.getAttribute("aria-describedby");
  expect(describedBy).toBeTruthy();
  expect(document.getElementById(describedBy!)?.textContent?.trim()).toBe("3 unread notifications");

  // With nothing unread there is no description to point at, and the control is still named.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 0 }, data: [] } });
  await client.refetchQueries({ queryKey: ["unread-notifications"] });
  // The fourth of four, and the one that would red first if this file ever does: the three
  // announcement waits guard assertions that a value is *unchanged*, where a stale read still
  // passes, and this one guards an assertion that a value *changed* from "3" to nothing, where a
  // stale read fails. Waited for rather than slept on, for the same reason as those three.
  await waitFor(() => expect(badgeText()).toBeNull());
  expect(screen.getByRole("button", { name: "Notifications" }).getAttribute("aria-describedby")).toBeNull();
});

it("names the bell and says whether the list is open", async () => {
  // The button's name used to be the badge, so it read "3 unread notifications, button" and became
  // unnamed the moment the list opened and the badge stopped rendering. The name is the control's
  // own now, and the open state is on the control rather than implied by which glyph is painted.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 3 }, data: [] } });
  mount();
  await waitFor(() => expect(badgeText()).toBe("3"));

  const bell = screen.getByRole("button", { name: "Notifications" });
  expect(bell.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(bell);
  expect(bell.getAttribute("aria-expanded")).toBe("true");
  // The badge is gone while the list is open, and the button keeps its name.
  expect(badgeText()).toBeNull();
  expect(screen.getByRole("button", { name: "Notifications" })).toBeTruthy();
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

it("asks for the unread count as a background read, so a failed poll says nothing", async () => {
  // The poll is not the buyer's action: it runs every thirty seconds, on a page they may be
  // reading for something else entirely. Without the flag the interceptor printed the gateway's
  // sentence as a toast, once per retry, over a search page that had rendered every product it
  // was asked for. The recent list is deliberately not quiet - the buyer opened the bell.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 0 }, data: [] } });
  mount();
  await waitFor(() => expect(getMock).toHaveBeenCalled());
  const [url, config] = getMock.mock.calls[0];
  expect(String(url)).toContain("get-user-notifications");
  expect(config).toEqual(expect.objectContaining({ quiet: true }));
});

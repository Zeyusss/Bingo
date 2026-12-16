/**
 * @jest-environment jsdom
 */
// The admin sidebar's badge follows the same rule as the buyer's bell: a count is printed only
// when a read answered with one. `notificationsData?.meta?.unreadCount || 0` turned a 200 that
// carried no meta into a zero, and a zero hides the badge, so a read that answered nothing
// looked exactly like an empty inbox.
//
// It is the same defect and the same operator in a second place, so it is fixed in the same
// cut and pinned the same way: a no-meta 200 keeps the last answered count, and a real zero
// clears the badge without a later no-meta read resurrecting the old number.
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => <a href="#" {...rest}>{children}</a>,
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("apps/admin-ui/src/hooks/useSidebar", () => ({
  __esModule: true,
  default: () => ({ activeSidebar: "/dashboard", setActiveSidebar: jest.fn() }),
}));
jest.mock("apps/admin-ui/src/hooks/useAdmin", () => ({
  __esModule: true,
  default: () => ({ admin: { id: "admin-1" } }),
  setAdminLoggingOut: jest.fn(),
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => getMock(...a), post: jest.fn() },
  setLoggingOut: jest.fn(),
}));

import Sidebar from "../../apps/admin-ui/src/app/shared/components/sidebar/index";

// The badge is the only red pill in the sidebar, and it sits on the notifications row.
// The badge is the picture of the count and the link's name carries it as words, so both are
// read: the number by its hook, the announcement by the link's accessible name.
const badge = () => {
  const el = document.querySelector('[data-testid="sidebar-unread-badge"]');
  return el ? (el.textContent || "").trim() : null;
};

const mount = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  render(
    <QueryClientProvider client={client}>
      <Sidebar />
    </QueryClientProvider>,
  );
  return client;
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("keeps the last answered count when a 200 carries no meta", async () => {
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 4 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(badge()).toBe("4"));

  getMock.mockResolvedValueOnce({ data: { data: [] } });
  await client.refetchQueries({ queryKey: ["admin-unread-notifications-count"] });
  await new Promise((r) => setTimeout(r, 50));

  expect(badge()).toBe("4");
});

it("puts the count in the link's name, not only in the badge", async () => {
  // The badge is a picture of the count; a reader needs the words. The link's name carries them,
  // and the badge is hidden from the reader so the number is not read twice.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 4 }, data: [] } });
  mount();
  await waitFor(() => expect(badge()).toBe("4"));
  expect(screen.getByRole("link", { name: "Notifications, 4 unread" })).toBeTruthy();
  expect(badge()).toBe("4");
});

it("treats a real zero as an answer, and does not resurrect the old count afterwards", async () => {
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 4 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(badge()).toBe("4"));

  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 0 }, data: [] } });
  await client.refetchQueries({ queryKey: ["admin-unread-notifications-count"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(badge()).toBeNull();

  getMock.mockResolvedValueOnce({ data: { data: [] } });
  await client.refetchQueries({ queryKey: ["admin-unread-notifications-count"] });
  await new Promise((r) => setTimeout(r, 50));
  expect(badge()).toBeNull();
});

it("sizes the badge to its content, so a hundred unread still fit the pill", async () => {
  // The same fixed 20x20 pill the seller sidebar and the bells carried: at three digits the text
  // needs 25.3px and the box gives 20, spilling 3px out of the circle. The floor replaces the width.
  getMock.mockResolvedValueOnce({ data: { meta: { unreadCount: 120 }, data: [] } });
  mount();
  await waitFor(() => expect(badge()).toBe("99+"));

  const el = document.querySelector('[data-testid="sidebar-unread-badge"]') as HTMLElement;
  const tokens = el.className.split(/\s+/);
  expect(tokens).toContain("min-w-5");
  expect(tokens).toContain("px-0.5");
  expect(tokens).toContain("h-5");
  expect(tokens).not.toContain("w-5");
});

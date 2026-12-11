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
import { render, waitFor, cleanup } from "@testing-library/react";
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
const badge = () => {
  const el = document.querySelector("span.bg-red-500");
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

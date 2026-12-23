/**
 * @jest-environment jsdom
 */
// Row 3849: the admin sidebar's unread-badge poll ran unmarked, so every failure of it went
// through the console's shared 5xx path and printed the gateway's sentence as a toast. The poll
// runs every thirty seconds whether or not the notifications page is open, and the badge already
// holds the last count that answered, so a failed attempt is not a failure of anything the admin
// did. On the refund queue that meant four identical toasts over a queue that had rendered
// correctly underneath, on the screen where money decisions are made.
//
// The flag travels in `requestOptions`, which is this console's spelling of it: `axiosInstance.get`
// strips `requestOptions` off the config and hands it to `requestManager.enqueue`, and the queue
// puts `quiet: true` on the request it makes (`requestManager.ts`, "The response interceptor reads
// this off the request config, so it has to travel with the request and not only in the queue's
// options"). The interceptor then reads it off `error.config` and stays silent.
//
// The assertions below read the second argument of `get`, the config slot. A bare top-level `quiet`
// is not the spelling this console's `get` accepts, and what rules that out is the type rather than
// the plumbing: the config type carries the flag only under `requestOptions`, so a top-level one is
// a type error even though the request manager would still put it on the request the interceptor
// reads. The negative assertion holds that property; it is not catching a flag that would vanish.
//
// The pin is `toMatchObject` plus that negative assertion, which is the shape #2668 established.
// The config is deliberately not compared whole: an option added here later is its own decision,
// and a whole-object compare would red on it and teach the next person that this spec is noise.
// What this spec holds is that the quiet flag is present and sits in the slot that carries it.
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

const UNREAD_URL = "/admin/api/get-all-notifications?limit=1&status=Unread";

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

it("marks the unread poll quiet, in the slot this console's get accepts", async () => {
  getMock.mockResolvedValue({ data: { meta: { unreadCount: 4 }, data: [] } });
  mount();
  await waitFor(() => expect(getMock).toHaveBeenCalled());

  const [url, config] = getMock.mock.calls[0];
  expect(url).toBe(UNREAD_URL);
  expect(config).toMatchObject({ requestOptions: { quiet: true } });
  // The flag has to be in the slot the type carries, and a bare top-level one must not appear:
  // that spelling is a type error, so a spec that let it through would be pinning something the
  // compiler refuses.
  expect(config.quiet).toBeUndefined();
});

it("marks every attempt quiet, not only the first one", async () => {
  getMock.mockResolvedValue({ data: { meta: { unreadCount: 4 }, data: [] } });
  const client = mount();
  await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));

  await client.refetchQueries({ queryKey: ["admin-unread-notifications-count"] });
  await client.refetchQueries({ queryKey: ["admin-unread-notifications-count"] });
  await waitFor(() => expect(getMock.mock.calls.length).toBeGreaterThanOrEqual(3));

  for (const call of getMock.mock.calls) {
    expect(call[1]).toMatchObject({ requestOptions: { quiet: true } });
    expect(call[1].quiet).toBeUndefined();
  }
});

it("still prints the count a quiet read answered, and announces it", async () => {
  getMock.mockResolvedValue({ data: { meta: { unreadCount: 3 }, data: [] } });
  mount();
  await waitFor(() => expect(badge()).toBe("3"));
  expect(screen.getByRole("link", { name: "Notifications, 3 unread" })).toBeTruthy();
  expect(getMock.mock.calls[0][1]).toMatchObject({ requestOptions: { quiet: true } });
  expect(getMock.mock.calls[0][1].quiet).toBeUndefined();
});

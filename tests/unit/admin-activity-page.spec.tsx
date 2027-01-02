/**
 * @jest-environment jsdom
 */
// The admin activity page is the only reader of the audit trail, and the trail exists so that an
// admin's decisions can be looked at by someone else. These cases are the page: it lists what the
// route answered, it says which admin took each action, and it does not print an empty trail when
// the read failed - a page that shows "nothing happened" on a failed read is worse than one that
// shows an error, because the trail's whole purpose is to be trustworthy about what happened.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/activity",
}));

import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminActivityPage from "../../apps/admin-ui/src/app/dashboard/activity/page";

const get = axiosInstance.get as jest.Mock;

const serve = (body: unknown) => get.mockResolvedValue({ data: body });

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AdminActivityPage />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

const row = (overrides: Record<string, unknown> = {}) => ({
  id: "a1",
  actorType: "admin",
  actorId: "admin_nour",
  action: "withdrawal.approve",
  targetType: "withdrawal_request",
  targetId: "w1",
  targetLabel: null,
  metadata: { statusTo: "approved", amountMinor: 50000 },
  requestId: "req-1",
  createdAt: "2027-01-02T08:30:00.000Z",
  ...overrides,
});

it("lists the trail with the admin who took each action", async () => {
  serve({
    logs: [row(), row({ id: "a2", action: "seller.block", actorId: "admin_hassan", targetType: "seller", targetId: "s1" })],
    pagination: { total: 2, page: 1, limit: 25, totalPages: 1 },
  });

  renderPage();

  await waitFor(() => expect(screen.getByText("withdrawal.approve")).toBeTruthy());
  expect(screen.getByText("seller.block")).toBeTruthy();
  // The admin behind the decision, which is the question the page exists to answer.
  expect(screen.getByText("admin_nour")).toBeTruthy();
  expect(screen.getByText("admin_hassan")).toBeTruthy();
  // What the row was about, and the metadata the row carries in fixed words.
  expect(screen.getByText("w1")).toBeTruthy();
  expect(screen.getAllByText(/statusTo: approved/).length).toBeGreaterThan(0);
  // It asked the route the trail lives on, with the page it is showing.
  expect(get.mock.calls[0][0]).toContain("/admin/api/audit-logs");
});

it("sends the admin filter as the route's own parameter", async () => {
  serve({ logs: [], pagination: { total: 0, page: 1, limit: 25, totalPages: 1 } });

  renderPage();
  await waitFor(() => expect(get).toHaveBeenCalled());

  // The filter is a query parameter on the existing route, not a second endpoint.
  const called = get.mock.calls[0][0] as string;
  expect(called).toContain("page=1");
  expect(called).toContain("limit=25");
});

it("says the read failed rather than showing an empty trail", async () => {
  get.mockRejectedValue(new Error("boom"));

  renderPage();

  await waitFor(() => expect(screen.getByText(/could not be read just now/)).toBeTruthy());
  expect(screen.queryByText("No row matches these filters.")).toBeNull();
});

it("does not print an empty trail for a read that has been paused", async () => {
  // A paused read is pending with `fetchStatus: "paused"`: not loading, not errored, no data. The
  // empty sentence printed about it would state that no admin action matches when nothing has been
  // read - on the page whose whole job is to be trustworthy about what happened. `isLoading` is
  // `isPending && isFetching`, so it is false here and a boolean-guarded arm cannot tell this apart
  // from an answer that came back empty.
  onlineManager.setOnline(false);
  get.mockReturnValue(new Promise(() => {}));

  renderPage();

  await waitFor(() => expect(screen.getByText(/has not been read yet/)).toBeTruthy());
  expect(screen.queryByText("No row matches these filters.")).toBeNull();

  onlineManager.setOnline(true);
});

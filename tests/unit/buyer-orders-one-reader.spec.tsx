/**
 * @jest-environment jsdom
 */
// One list, one reader, one request.
//
// The profile page prints the buyer's orders twice over: the cards and the
// recent-orders strip above, the table in its own tab below. Each had its own
// query for the same route - the page through bare `axios`, the table through
// the app's instance - so one page load was two requests for one list, and the
// request that fed the cards was the one that could not refresh a session:
// bare `axios` carries no base URL, no credentials, no refresh-and-retry.
//
// This file pins the three things that fix has to keep: one request per page
// load even with the table open, that request going through the app's instance,
// and no request at all when there is no buyer session to ask about.
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createOptimizedQueryClient } from "../../apps/user-ui/src/utils/queryConfig";

const bareGet = jest.fn();
const instanceGet = jest.fn();
let sessionUser: any = { id: "user-1", name: "Zeyad", email: "z@example.com" };

jest.mock("axios", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => bareGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => instanceGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({
  __esModule: true,
  default: () => ({ user: sessionUser, isLoading: false }),
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: Object.assign(() => ({}), {
    getState: () => ({ clearSessionData: jest.fn() }),
  }),
}));
jest.mock("apps/user-ui/src/shared/components/profile/ProfilePictureUpload", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/profile/FollowingSection", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/change-password", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/cards/quick-action.card", () => ({
  __esModule: true,
  default: () => <div />,
}));

import ProfilePage from "../../apps/user-ui/src/app/(routes)/profile/page";
import OrdersTable from "../../apps/user-ui/src/shared/components/tables/orders-table";

const ORDERS_ROUTE = "get-user-orders";

const orders = [
  { id: "64b7f0f0f0f0f0f0f0f0f0f001", status: "Paid", deliveryStatus: "Delivered", total: 120 },
  { id: "64b7f0f0f0f0f0f0f0f0f0f002", status: "Paid", deliveryStatus: "Placed", total: 80 },
];

const asksForOrders = (mock: jest.Mock) =>
  mock.mock.calls.filter(([url]) => String(url).includes(ORDERS_ROUTE));

beforeEach(() => {
  jest.clearAllMocks();
  sessionUser = { id: "user-1", name: "Zeyad", email: "z@example.com" };
  bareGet.mockImplementation(async () => ({ data: { orders } }));
  instanceGet.mockImplementation(async (url: string) =>
    String(url).includes(ORDERS_ROUTE)
      ? { data: { orders } }
      : {
          data: {
            notifications: [],
            meta: { totalNotifications: 0, unreadCount: 0, totalPages: 0, currentPage: 1 },
          },
        },
  );
});

afterEach(cleanup);

// The client the app actually builds, not a hand-made one. The first version of this spec
// constructed a bare QueryClient with no defaults, so its staleTime was zero - which is not the
// app's (five minutes, utils/queryConfig.ts) - and a second observer refetched on mount in the
// spec while it does not in production. The case below is about one page load being one request,
// so it has to run on the same freshness rule the page runs on. `retry: false` is kept because a
// unit test should not wait out the app's backoff.
const renderPage = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({
        defaultOptions: { queries: { ...createOptimizedQueryClient().getDefaultOptions().queries, retry: false } },
      })}
    >
      <ProfilePage />
    </QueryClientProvider>,
  );

describe("the buyer's order list on the profile page", () => {
  it("is asked for once, even with the table open beside the cards", async () => {
    renderPage();
    await waitFor(() => expect(asksForOrders(instanceGet)).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: /My Orders/i }));
    // The table is mounted now - its own column header is on screen - and it reads
    // the entry the page already filled instead of asking the route again.
    // The column is headed "Order" now that it prints the short number rather than an id.
    await waitFor(() => expect(screen.getByText(/^Order$/i)).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(asksForOrders(instanceGet)).toHaveLength(1);
  });

  it("goes through the app's instance, never bare axios", async () => {
    renderPage();
    await waitFor(() => expect(asksForOrders(instanceGet)).toHaveLength(1));

    // Bare axios has no base URL, no credentials and no refresh-on-401, so the
    // cards it fed were the one surface a stale session could not reach.
    expect(asksForOrders(bareGet)).toHaveLength(0);
  });

  it("is not asked for at all when there is no buyer session", async () => {
    sessionUser = null;
    renderPage();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(asksForOrders(instanceGet)).toHaveLength(0);
    expect(asksForOrders(bareGet)).toHaveLength(0);
  });

  // The required prop is only a guard if the table honours it. Nothing else pins that: the page
  // does not render this table at all without a session, and the other two specs that mount it
  // pass `true`, so a table that called useUserOrders() with no argument would leave every case in
  // this file green while asking the route with no session - the state the required prop exists
  // to prevent. Both directions, because a table that never asked at all would satisfy the first
  // half on its own.
  it("asks the route only when the prop it was given says there is a session", async () => {
    const renderTable = (enabled: boolean) =>
      render(
        <QueryClientProvider
          client={new QueryClient({
            defaultOptions: {
              queries: { ...createOptimizedQueryClient().getDefaultOptions().queries, retry: false },
            },
          })}
        >
          <OrdersTable enabled={enabled} />
        </QueryClientProvider>,
      );

    renderTable(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(asksForOrders(instanceGet)).toHaveLength(0);
    expect(asksForOrders(bareGet)).toHaveLength(0);

    cleanup();
    renderTable(true);
    await waitFor(() => expect(asksForOrders(instanceGet)).toHaveLength(1));
  });
});

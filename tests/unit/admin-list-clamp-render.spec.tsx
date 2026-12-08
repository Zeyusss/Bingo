/**
 * @jest-environment jsdom
 */
// The three admin screens whose paging was only ever asserted at the source.
//
// tests/unit/admin-orders-page-clamp.spec.ts proved that clampPage behaves and
// that each screen's source contains a clamp call. That is not the same claim:
// a screen that calls the helper and drops its result passed. These render the
// real components, drive the pager, and assert what is on the screen - the
// clamped page and the rows of that page. Delete the setPage/clamp wiring and
// each of these fails on the rendered text.
import React from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

// admin-ui resolves "@/utils/..." through its Next tsconfig, which Jest does not
// read. Only two helpers are needed, so they are stubbed here rather than
// teaching the shared config a second root.
jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);

jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const useQueryMock = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  keepPreviousData: (previous: any) => previous,
  useQuery: (options: any) => useQueryMock(options),
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import NotificationsPage from "../../apps/admin-ui/src/app/dashboard/notifications/page";
import OrdersPage from "../../apps/admin-ui/src/app/dashboard/orders/page";
import RefundsNeedingAttentionPage from "../../apps/admin-ui/src/app/dashboard/refunds/page";
import CronJobsPage from "../../apps/admin-ui/src/app/dashboard/cron-jobs/page";

const http = axiosInstance as any;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("notifications", () => {
  const notification = (id: string, title: string) => ({
    id,
    title,
    message: "body",
    status: "Unread" as const,
    createdAt: "2026-11-01T10:00:00Z",
    creatorId: "u1",
  });

  // Page 1 has two pages; page 2 comes back as the only page, which is what
  // deleting the last rows leaves behind.
  const payloadFor = (page: number) =>
    page === 1
      ? { data: [notification("n1", "First page notification")], meta: { totalNotifications: 11, currentPage: 1, totalPages: 2, unreadCount: 1 } }
      : { data: [notification("n2", "Second page notification")], meta: { totalNotifications: 1, currentPage: 2, totalPages: 1, unreadCount: 1 } };

  it("lands back on the page that has rows when the list shrinks under it", async () => {
    useQueryMock.mockImplementation((options: any) => {
      const page = options.queryKey[1] as number;
      return { data: payloadFor(page), isLoading: false, error: null };
    });

    render(React.createElement(NotificationsPage));
    expect(screen.getByText(/Showing page 1 of 2/)).toBeTruthy();
    expect(screen.getByText("First page notification")).toBeTruthy();

    fireEvent.click(screen.getByText("Next"));

    // The screen asked for page 2, got one page back, and shows page 1 again.
    await waitFor(() => expect(screen.getByText(/Showing page 1 of 2/)).toBeTruthy());
    expect(screen.queryByText(/Showing page 2 of 1/)).toBeNull();
    expect(screen.getByText("First page notification")).toBeTruthy();
  });
});

describe("orders", () => {
  // This is the case Muse reproduced by hand: he deleted the setPage call from
  // this screen and the source-level spec still passed 3/3.
  const orderPage = (page: number, totalPages: number) => ({
    orders: [{ id: `order-${page}`, status: "Delivered", total: 100, user: { name: "Buyer" } }],
    currentPage: page,
    totalPages,
    total: totalPages * 10,
  });

  it("steps back from a page the data no longer reaches", async () => {
    const requested: number[] = [];
    // Pages 1 and 2 both offer three pages, so Next stays enabled. Asking for
    // page 3 is when the list turns out to be two pages long: the server
    // answers page 3 of 2, and everything after that reads two pages.
    let shrunk = false;
    useQueryMock.mockImplementation((options: any) => {
      const page = options.queryKey[1] as number;
      requested.push(page);
      if (page >= 3) shrunk = true;
      // The server echoes the page it was asked for, so the overshoot really does
      // say "page 3 of 2" - which is the text the unclamped screen renders.
      const totalPages = shrunk ? 2 : 3;
      return { data: orderPage(page, totalPages), isLoading: false };
    });

    render(React.createElement(OrdersPage));
    await waitFor(() => expect(screen.getByText(/Page 1 of 3/)).toBeTruthy());

    fireEvent.click(screen.getByText("Next"));
    await waitFor(() => expect(screen.getByText(/Page 2 of 3/)).toBeTruthy());
    fireEvent.click(screen.getByText("Next"));

    // The pager never reads "Page 3 of 2", and the page it lands on is 2.
    await waitFor(() => expect(screen.getByText(/Page 2 of 2/)).toBeTruthy());
    expect(screen.queryByText(/Page 3 of 2/)).toBeNull();
    expect(requested[requested.length - 1]).toBe(2);
  });
});

describe("refunds", () => {
  it("lands back on the page that has rows when the queue shrinks under it", async () => {
    const requested: number[] = [];
    http.get.mockImplementation(async (url: string) => {
      const page = Number(new URL(url, "http://x").searchParams.get("page"));
      requested.push(page);
      return page === 1
        ? { data: { orders: [], total: 21, totalPages: 2 } }
        : { data: { orders: [], total: 1, totalPages: 1 } };
    });

    render(React.createElement(RefundsNeedingAttentionPage));
    await waitFor(() => expect(screen.getByText(/Page 1 of 2/)).toBeTruthy());

    fireEvent.click(screen.getByText("Next"));

    // Page 2 came back as the only page, so the screen steps back to page 1
    // rather than sitting past the end.
    await waitFor(() => expect(screen.getByText(/Page 1 of 1/)).toBeTruthy());
    expect(screen.queryByText(/Page 2 of 1/)).toBeNull();
    expect(requested).toContain(2);
    expect(requested[requested.length - 1]).toBe(1);
  });
  it("does not count a blocked row as work for a person", async () => {
    // The page holds one row, and it is the one that cannot be settled by hand.
    // "1 refund needs a person, and 1 on this page cannot be settled by hand" read
    // as two rows and still invited the action.
    http.get.mockResolvedValue({
      data: {
        orders: [
          {
            id: "o1",
            status: "Paid",
            refundStatus: "manual",
            refundOwedMinor: 40000,
            total: 400,
            canSettle: false,
            handPayoutBlocked:
              "This payment was taken back through a chargeback, so the buyer already has the money.",
          },
        ],
        total: 1,
        totalPages: 1,
      },
    });

    render(React.createElement(RefundsNeedingAttentionPage));

    await waitFor(() =>
      expect(screen.getByText(/No refund on this page can be settled by hand/)).toBeTruthy()
    );
    expect(screen.getByText(/The one row here is blocked by a chargeback/)).toBeTruthy();
    expect(screen.queryByText(/refund needs a person/)).toBeNull();
  });
});

describe("cron jobs", () => {
  const job = (id: string, name: string) => ({
    id,
    name,
    status: "active",
    category: "maintenance",
    schedule: "0 0 * * *",
    lastRun: "2026-11-01T10:00:00Z",
    registered: true,
    service: "order-service",
    successRate: 100,
    totalRuns: 3,
    failedRuns: 0,
  });

  it("adopts the server's page only when that page has rows", async () => {
    const requested: number[] = [];
    // Until page 3 is asked for the list is 25 rows over 3 pages. Asking for
    // page 3 is the moment the data has shrunk to 5 rows on one page.
    let shrunk = false;
    const statsPayload = { data: { total: 25, active: 25, successful: 25, failed: 0, running: 0, pending: 0, categories: { maintenance: 25 } } };

    global.fetch = jest.fn(async (url: any) => {
      const href = String(url);
      if (href.includes("/cron-jobs/stats")) {
        return { ok: true, json: async () => statsPayload } as any;
      }
      if (href.includes("/cron-jobs/categories")) {
        return { ok: true, json: async () => ({ data: ["maintenance"] }) } as any;
      }
      const page = Number(new URL(href, "http://x").searchParams.get("page"));
      requested.push(page);
      if (page === 3) {
        // The response to the request that overshoots: the server says page 3
        // of 1. Everything after this point reads the shrunk list.
        shrunk = true;
        return { ok: true, json: async () => ({ data: { jobs: [], pagination: { currentPage: 3, totalPages: 1, totalItems: 5, itemsPerPage: 10, hasNext: false, hasPrev: true } } }) } as any;
      }
      const pagination = shrunk
        ? { currentPage: 1, totalPages: 1, totalItems: 5, itemsPerPage: 10, hasNext: false, hasPrev: false }
        : { currentPage: page, totalPages: 3, totalItems: 25, itemsPerPage: 10, hasNext: page < 3, hasPrev: page > 1 };
      return { ok: true, json: async () => ({ data: { jobs: [job("j1", "Nightly cleanup")], pagination } }) } as any;
    }) as any;

    render(React.createElement(CronJobsPage));
    await waitFor(() => expect(screen.getByText(/Page 1 of 3/)).toBeTruthy());

    fireEvent.click(screen.getByText("Next"));
    await waitFor(() => expect(screen.getByText(/Page 2 of 3/)).toBeTruthy());
    fireEvent.click(screen.getByText("Next"));

    // The server answered page 3 of 1: the screen adopts page 1, not page 3,
    // and the table is not left empty under a pager that claims page 3.
    await waitFor(() => expect(screen.getByText("Nightly cleanup")).toBeTruthy());
    expect(screen.queryByText(/Page 3 of 1/)).toBeNull();
    expect(requested[requested.length - 1]).toBe(1);
    expect(requested).toContain(3);
  });
});

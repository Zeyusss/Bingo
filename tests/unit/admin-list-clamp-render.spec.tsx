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

  it("puts two different words on a stopped job and a job that never started", async () => {
    // Row 1387. Both rows used to read Pending, so the screen could not show the
    // one thing an operator needs from it: whether a job that should be running
    // has stopped. The row the server marks overdue carries how late it is.
    const statsPayload = { data: { total: 4, active: 4, successful: 1, failed: 0, running: 1, pending: 1, overdue: 3, categories: { maintenance: 4 } } };
    const stopped = {
      id: "case_sweep",
      name: "Case sweep",
      status: "Overdue",
      lastStatus: "Success",
      category: "maintenance",
      schedule: "*/15 * * * *",
      lastRun: "2026-11-01T10:00:00Z",
      registered: true,
      service: "order-service",
      overdue: true,
      overdueByMs: 41 * 60 * 1000,
      intervalMs: 15 * 60 * 1000,
    };
    // A run in flight: the row reads Running and says since when, so a slow run is
    // not mistaken for a stopped job. It is also past its own gap, which is the
    // case the two notes used to disagree about: the controller still reports the
    // lateness, and the row must not print it beside the word Running.
    const inFlight = {
      ...stopped,
      id: "reconciliation_sweep",
      name: "Reconciliation sweep",
      status: "Running",
      lastStatus: "Success",
      overdue: true,
      overdueByMs: 12 * 60 * 1000,
      runningSince: "2026-11-01T10:02:00Z",
    };
    // Seconds past its gap, not minutes: the figure must never read "0m late".
    const justLate = {
      ...stopped,
      id: "seller_ledger_repair",
      name: "Seller ledger repair",
      overdueByMs: 20_000,
    };
    const never = {
      ...stopped,
      id: "help_notify_sweep",
      name: "Help notify sweep",
      status: "Pending",
      lastStatus: "Pending",
      lastRun: null,
      overdue: false,
      overdueByMs: null,
    };

    // The list honours the status query, because a stub that ignored it would make
    // "the cards did not follow the filter" unprovable.
    global.fetch = jest.fn(async (url: any) => {
      const href = String(url);
      const wanted = new URL(href, "http://x").searchParams.get("status");
      const rows = [stopped, inFlight, justLate, never];
      const shown = wanted && wanted !== "all" ? rows.filter((row) => row.status.toLowerCase() === wanted) : rows;
      if (href.includes("/cron-jobs/stats")) {
        return { ok: true, json: async () => statsPayload } as any;
      }
      if (href.includes("/cron-jobs/categories")) {
        return { ok: true, json: async () => ({ data: ["maintenance"] }) } as any;
      }
      if (href.includes("/cron-jobs")) {
        return {
          ok: true,
          json: async () => ({
            data: {
              jobs: shown,
              pagination: { currentPage: 1, totalPages: 1, totalItems: 2, itemsPerPage: 10, hasNext: false, hasPrev: false },
              // Present and empty, so the record-failure panel renders and its copy
              // is on the screen to be read.
              recordFailures: { rows: [], readError: null },
            },
          }),
        } as any;
      }
      return { ok: true, json: async () => ({ data: {} }) } as any;
    }) as any;

    render(React.createElement(CronJobsPage));

    await waitFor(() => expect(screen.getByText("Case sweep")).toBeTruthy());
    // The badge, not the filter option that offers the same word.
    const badge = (word: string) =>
      screen.getAllByText(word).filter((element) => element.tagName === "SPAN");
    expect(badge("Overdue")).toHaveLength(2);
    expect(badge("Pending")).toHaveLength(1);
    // The count is on the page, not only in the payload: the card exists and
    // carries the number the server sent.
    const overdueCard = screen.getByText("Overdue", { selector: "p" });
    expect(overdueCard.parentElement?.textContent).toContain("3");
    // How late, said in the unit that reads at that size, and on one line: the
    // frame at 1024 broke "late by 41m" across two lines when the figure came
    // after the words, so the figure leads and the cell cannot break it.
    const late = screen.getByText("41m late");
    expect(String(late.className).split(/\s+/)).toContain("whitespace-nowrap");
    // The stopped row also says what its last run did, so a failed-then-stopped
    // job does not read as a plain stop.
    expect(screen.getAllByText("last run success").length).toBeGreaterThanOrEqual(1);
    // A run in flight is Running, not Overdue, and the row says since when.
    expect(badge("Running")).toHaveLength(1);
    expect(screen.getByText(/^since /)).toBeTruthy();
    // Under a minute reads as under a minute, never as zero.
    expect(screen.getByText("under 1m late")).toBeTruthy();
    // The help text claims only what the code establishes: Overdue means the last
    // recorded run is older than the job's own schedule, not that the process is
    // known to have stopped. The modal is opened so the sentence is read where an
    // operator reads it, not inferred from the source.
    fireEvent.click(screen.getByText("Help"));
    await waitFor(() => expect(screen.getByText("Cron Jobs Management Help")).toBeTruthy());
    expect(document.body.textContent).toContain("older than its own schedule plus slack");
    expect(document.body.textContent).not.toContain("so it has stopped");
    // And the record-failure panel does not name a state this row removed: a job
    // whose write failed keeps its previous run and reads Overdue, it does not
    // show as Never. Both halves are checked, because a sentence that only has to
    // be absent is a sentence that could be absent from a panel that never
    // rendered.
    // The cards count the whole fleet, and the row says so on the screen rather
    // than in a comment: filtering to Overdue leaves two rows and the counts
    // unmoved, with the label above them explaining the gap.
    const cardCounts = () =>
      Object.fromEntries(
        Array.from(document.querySelectorAll("[data-stat]")).map((el) => [
          el.textContent?.trim() ?? "",
          el.nextElementSibling?.textContent?.trim() ?? "",
        ]),
      );
    expect(screen.getByText("Across all jobs")).toBeTruthy();
    expect(screen.getByText("The filters below narrow the table, not these counts.")).toBeTruthy();
    expect(cardCounts()["Total"]).toBe("4");
    expect(cardCounts()["Overdue"]).toBe("3");

    // One row, one story: the run in flight says since when it has been going and
    // does not also print "12m late" beside the word Running, while the job that
    // has stopped keeps its lateness.
    const rowFor = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;
    expect(rowFor("Reconciliation sweep").textContent).toContain("since");
    expect(rowFor("Reconciliation sweep").textContent).not.toContain("late");
    expect(rowFor("Case sweep").textContent).toContain("41m late");

    fireEvent.change(screen.getByDisplayValue("All Status"), { target: { value: "overdue" } });
    // Both conditions in one wait: the table is empty while the filtered fetch is
    // in flight, and "the other row is gone" is true then for the wrong reason.
    await waitFor(() => {
      expect(screen.getByText("Case sweep")).toBeTruthy();
      expect(screen.queryByText("Reconciliation sweep")).toBeNull();
    });
    // Two rows left in the table, and the counts above it unchanged.
    expect(screen.queryByText("Help notify sweep")).toBeNull();
    expect(cardCounts()["Total"]).toBe("4");
    expect(cardCounts()["Overdue"]).toBe("3");
    expect(screen.getByText("Across all jobs")).toBeTruthy();

    const panel = screen.getByTestId("record-failures");
    expect(panel.textContent).toContain("keeps the last run that was written");
    expect(panel.textContent).not.toContain("the same as a job that stopped");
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

/**
 * @jest-environment jsdom
 */
// Row 2043, the cell end: a schedule the describer refuses printed its expression twice.
//
// The endpoint used to fall back from the label to the expression for `frequency`, and the row
// renders `schedule: entry.expression` in the column beside it - so a refused label put the same
// string in two columns, one in mono where a reader looks for the expression and one in the font of
// a sentence, wrapping in a 96px cell. A dash fixed the wrapping and lost the information: it read as
// missing data, and its title is unreachable on a phone. So the expression is back, in the schedule's
// own font, and `frequencyIsExpression` is what tells the page to use it.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

import CronJobsPage from "../../apps/admin-ui/src/app/dashboard/cron-jobs/page";

const jsonOk = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as any);

const job = (over: Record<string, any>) => ({
  id: "seller_ledger_repair",
  name: "Seller ledger repair",
  description: "",
  schedule: "*/31 9 * * *",
  frequency: "",
  service: "order-service",
  category: "Database Maintenance",
  isActive: true,
  registered: true,
  status: "Success",
  lastRun: null,
  lastDuration: 12,
  ...over,
});

const serve = (jobs: any[]) => {
  (global as any).fetch = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all"))
      return jsonOk({
        success: true,
        data: {
          jobs,
          pagination: { currentPage: 1, totalPages: 1, totalItems: jobs.length, itemsPerPage: 10, hasNext: false, hasPrev: false },
          stats: { total: jobs.length, active: jobs.length, successful: 0, failed: 0, running: 0, pending: 0, categories: {} },
          recordFailures: { rows: [], readError: null },
        },
      });
    if (url === "/admin/api/cron-jobs/stats") return jsonOk({ success: true, data: { total: jobs.length } });
    if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
    return jsonOk({ jobRecordHealth: { writeFailures: 0, lastWriteFailure: null } });
  });
};

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("a schedule with no plain-language reading", () => {
  it("prints the expression in the schedule's own font when there are no words", async () => {
    serve([job({ frequency: "*/31 9 * * *", frequencyIsExpression: true })]);

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-job-row")).toBeTruthy());
    const cell = screen.getByTestId("cron-frequency");
    expect(cell.textContent?.trim()).toBe("*/31 9 * * *");
    // Mono is the whole point: the same token as the Schedule column, not a sentence carrying a
    // value. A cell that printed it in the body font would be the label-that-failed reading again.
    expect(cell.querySelector("span.font-mono")).toBeTruthy();
  });

  it("prints the words in the body font when the describer produced them", async () => {
    serve([job({ frequency: "Every 30 minutes", schedule: "*/30 * * * *", frequencyIsExpression: false })]);

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-job-row")).toBeTruthy());
    const cell = screen.getByTestId("cron-frequency");
    expect(cell.textContent?.trim()).toBe("Every 30 minutes");
    expect(cell.querySelector("span.font-mono")).toBeNull();
  });
});

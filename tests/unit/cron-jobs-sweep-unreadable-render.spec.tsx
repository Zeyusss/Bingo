/**
 * @jest-environment jsdom
 */
// The case sweep's two kinds of trouble, on the page an operator reads.
//
// The sweep names each document it could not read under `unreadable` and each write that did not
// land under `failed`. Both are lists, so the badge that reads a numeric `asked`/`failed` pair
// said nothing about this job: a run red because one `order_cases` document will not convert and a
// run red because a write needs retrying drew the same word, "Failed". They are not the same
// problem - the first needs a person to look at a record, the second retries itself - so the row
// has to say which one it is.
//
// The count carries no denominator on purpose. The sweep reads a limited page, not a population,
// so "1 of 25" would be a total the run never measured; "1 unreadable" is what it knows.
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

import CronJobsPage from "../../apps/admin-ui/src/app/dashboard/cron-jobs/page";

const job = {
  id: "case_sweep",
  name: "Case sweep",
  description: "",
  schedule: "*/15 * * * *",
  frequency: "Every 15 minutes",
  service: "order-service",
  category: "Database Maintenance",
  isActive: true,
  registered: true,
  status: "Failed",
  lastRun: null,
  lastDuration: 12,
};

const statsResponse = {
  success: true,
  data: { total: 1, active: 1, successful: 0, failed: 1, running: 0, pending: 0, categories: {} },
};

const jsonOk = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as any);

const healthy = { jobRecordHealth: { writeFailures: 0, lastWriteFailure: null } };

const sweepRow = (details: Record<string, unknown>, status = "Failed", id = "case_sweep", name = "Case sweep") => ({
  ...job,
  id,
  name,
  status,
  lastDetails: details,
});

// The two lists as the sweep records them, in the shape its own pushes build: `{step, id, field}`
// for a document, and `{id, step, error}` for a step. The failed entry here is a pre-write failure,
// the freeze pass refusing because another open case still holds the order - the shape the sweep
// records before it writes anything, which is why the label is not "write failure".
const unreadableEntry = { step: "due", id: "case-bad", field: "helpRequestId" };
const refusedFreezeEntry = {
  id: "case-A",
  step: "freeze",
  error: "case-A is held by another open case on order-1, so this run did not freeze order-1",
};

const serve = (row: Record<string, unknown>, history: Record<string, unknown>[] = []) => {
  const fetchMock = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all"))
      return jsonOk({
        success: true,
        data: {
          jobs: [row],
          pagination: { currentPage: 1, totalPages: 1, totalItems: 1, itemsPerPage: 10, hasNext: false, hasPrev: false },
          stats: statsResponse.data,
          recordFailures: { rows: [], readError: null },
        },
      });
    if (url === "/admin/api/cron-jobs/stats") return jsonOk(statsResponse);
    if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
    if (url.startsWith("/admin/api/cron-jobs/details/"))
      return jsonOk({
        success: true,
        data: { job: row, executionHistory: history, recentLogs: [], performance: {} },
      });
    return jsonOk(healthy);
  });
  (global as any).fetch = fetchMock;
  return fetchMock;
};

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

it("tells an unreadable document from a step the sweep refused before writing", async () => {
  serve(sweepRow({ unreadable: [unreadableEntry], failed: [refusedFreezeEntry] }));

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  // The word still says the run did not finish its work; the counts say why, and they are
  // counted apart because the repairs are different.
  expect(row.textContent).toContain("Failed");
  expect(row.textContent).toContain("1 unreadable");
  expect(row.textContent).toContain("1 processing failure");
});

it("says only the unreadable count when every step finished", async () => {
  serve(sweepRow({ unreadable: [unreadableEntry], failed: [] }));

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Failed - 1 unreadable");
  expect(row.textContent).not.toContain("processing failure");
});

it("says only the processing failures when every document could be read", async () => {
  serve(sweepRow({ unreadable: [], failed: [refusedFreezeEntry, { ...refusedFreezeEntry, id: "case-B" }] }));

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Failed - 2 processing failures");
  expect(row.textContent).not.toContain("unreadable");
});

it("goes back to the plain word on the run that read everything", async () => {
  // The recovery signal: the repair happened, the next sweep covered its whole page, and the row
  // stops carrying a count. A run that keeps a stale suffix after the document is fixed would
  // leave an operator chasing something that is already gone.
  serve(sweepRow({ unreadable: [], failed: [] }, "Success"));

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Success");
  expect(row.textContent).not.toContain("unreadable");
  expect(row.textContent).not.toContain("processing failure");
});

it("still draws the numeric pair another sweep reports", async () => {
  // The dispute stamp sweep reports counts, not lists, and its badge is unchanged: this cut adds a
  // second shape rather than replacing the first.
  serve(sweepRow({ asked: 25, failed: 1 }, "Success", "dispute_stamp_sweep", "Dispute stamp sweep"));

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Success - 1 of 25 unreadable");
});

it("keeps the split in the details panel, from the same run the row read", async () => {
  const row = sweepRow({ unreadable: [unreadableEntry], failed: [refusedFreezeEntry] });
  serve(row);

  render(<CronJobsPage />);

  await screen.findByTestId("cron-job-row");
  fireEvent.click(screen.getByRole("button", { name: /view/i }));

  const heading = await screen.findByText(/Job Details: Case sweep/);
  const dialog = heading.parentElement?.parentElement as HTMLElement;
  await waitFor(() => expect(dialog.textContent).toContain("Failed - 1 unreadable, 1 processing failure"));
});

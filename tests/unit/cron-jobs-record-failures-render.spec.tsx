/**
 * @jest-environment jsdom
 */
// Row 463: the cron jobs page, rendered.
//
// The API has carried the runs that could not be recorded since row 402, and
// nothing on this page read them, so the dashboard went on printing "Never" for
// a job that had run and failed to record - the same thing it prints for a job
// that stopped. These assert what the screen says, not what the source contains:
// the failure row, a broken read shown as a broken read, and the per-process
// counter either displayed or reported as unreadable rather than as zero.
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

import CronJobsPage from "../../apps/admin-ui/src/app/dashboard/cron-jobs/page";

const job = {
  id: "case_sweep",
  name: "Case sweep",
  description: "",
  schedule: "*/5 * * * *",
  frequency: "Every 5 minutes",
  service: "order-service",
  category: "Database Maintenance",
  isActive: true,
  registered: true,
  status: "Success",
  lastRun: null,
  lastDuration: 12,
};

const jobsResponse = (recordFailures: any) => ({
  success: true,
  data: {
    jobs: [job],
    pagination: { currentPage: 1, totalPages: 1, totalItems: 1, itemsPerPage: 10, hasNext: false, hasPrev: false },
    stats: { total: 1, active: 1, successful: 1, failed: 0, running: 0, pending: 0, categories: {} },
    recordFailures,
  },
});

const statsResponse = {
  success: true,
  data: { total: 1, active: 1, successful: 1, failed: 0, running: 0, pending: 0, categories: {} },
};

const jsonOk = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as any);

const mockFetch = (recordFailures: any, health: Record<string, any>) => {
  const fetchMock = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all")) return jsonOk(jobsResponse(recordFailures));
    if (url === "/admin/api/cron-jobs/stats") return jsonOk(statsResponse);
    if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
    const service = Object.keys(health).find(
      (key) => url === `/${key.replace(/-service$/, "")}/health`
    );
    if (service) {
      const answer = health[service];
      if (answer === "down") return Promise.reject(new Error("connection refused"));
      if (answer === "not ok") return Promise.resolve({ ok: false, status: 502, json: async () => ({}) } as any);
      return jsonOk(answer);
    }
    return Promise.reject(new Error(`unexpected fetch ${url}`));
  });
  (global as any).fetch = fetchMock;
  return fetchMock;
};

const healthy = { jobRecordHealth: { writeFailures: 0, lastWriteFailure: null } };

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

// Register 1687: a run that finished but could not read part of its own work records
// Success, and Success is true. What the word cannot say is whether the run read
// everything it asked, and that number was in the details with nothing rendering it -
// so a sweep that asked 25 payments and could not read 1 looked on this page exactly
// like a run that read all 25.
const withDetails = (details: any, status = "Success", id = "dispute_stamp_sweep") => ({
  ...job,
  id,
  name: "Dispute stamp sweep",
  status,
  lastDetails: details,
});

const serve = (jobs: any[]) => {
  const fetchMock = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all"))
      return jsonOk({
        success: true,
        data: {
          jobs,
          pagination: { currentPage: 1, totalPages: 1, totalItems: jobs.length, itemsPerPage: 10, hasNext: false, hasPrev: false },
          stats: { total: jobs.length, active: jobs.length, successful: jobs.length, failed: 0, running: 0, pending: 0, categories: {} },
          recordFailures: { rows: [], readError: null },
        },
      });
    if (url === "/admin/api/cron-jobs/stats") return jsonOk(statsResponse);
    if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
    return jsonOk(healthy);
  });
  (global as any).fetch = fetchMock;
};

it("prints how much of its own work a finished run could not read, beside the word", async () => {
  serve([withDetails({ asked: 25, failed: 1 })]);

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  // The word stays the word, and the count sits beside it: no third state, and no
  // second source for "Success".
  expect(row.textContent).toContain("Success - 1 of 25 unreadable");
});

it("leaves a clean run plain, so the counted row is the one that stands out", async () => {
  // A suffix on every clean row is the language of failure spent on a healthy run,
  // and on a table of twelve clean rows it is twelve readings to find the one that
  // matters. The two runs still do not look the same: one carries the count, the
  // other is the plain word.
  serve([withDetails({ asked: 25, failed: 0 })]);

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Success");
  expect(row.textContent).not.toContain("unreadable");
});

it("shows the word alone when the run's details carry no count", async () => {
  // Most jobs return details, and none of them should grow a badge: these counts are
  // not about readability at all.
  serve([withDetails({ deleted: 4, refreshed: 12 }, "Success", "order_mark_abandoned")]);

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Success");
  expect(row.textContent).not.toContain("unreadable");
});

it("shows the word alone when the numbers are not a count of anything", async () => {
  // Half a payment is not a payment: a fractional or impossible pair would put a
  // number on the row that no run could have produced.
  for (const details of [{ asked: 25.5, failed: 1 }, { asked: 25, failed: 26 }, { asked: 0, failed: 0 }, { asked: "25", failed: 1 }]) {
    serve([withDetails(details)]);
    render(<CronJobsPage />);

    const row = await screen.findByTestId("cron-job-row");
    expect(row.textContent).toContain("Success");
    expect(row.textContent).not.toContain("unreadable");
    cleanup();
  }
});

it("shows the word alone when the badge is about the job now, not the run", async () => {
  // Overdue describes the job at this moment; the details belong to the run that
  // stopped, so a count beside "Overdue" would be a fact about something else.
  serve([withDetails({ asked: 25, failed: 1 }, "Overdue")]);

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Overdue");
  expect(row.textContent).not.toContain("unreadable");
});

it("shows the same count in the details panel, from the same row the list read", async () => {
  const row = withDetails({ asked: 25, failed: 1 });
  const fetchMock = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all"))
      return jsonOk({
        success: true,
        data: {
          jobs: [row],
          pagination: { currentPage: 1, totalPages: 1, totalItems: 1, itemsPerPage: 10, hasNext: false, hasPrev: false },
          stats: { total: 1, active: 1, successful: 1, failed: 0, running: 0, pending: 0, categories: {} },
          recordFailures: { rows: [], readError: null },
        },
      });
    if (url === "/admin/api/cron-jobs/stats") return jsonOk(statsResponse);
    if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
    if (url.startsWith("/admin/api/cron-jobs/details/"))
      return jsonOk({
        success: true,
        data: {
          job: row,
          // The run's details are also in the history, under a key of their own.
          // The panel must not prefer that copy: one number, one source.
          executionHistory: [{ id: "exec_1", startTime: "2026-12-06T15:05:00.000Z", endTime: "2026-12-06T15:05:01.200Z", status: "Success", duration: 1200, details: {} }],
          recentLogs: [],
          performance: {},
        },
      });
    return jsonOk(healthy);
  });
  (global as any).fetch = fetchMock;

  render(<CronJobsPage />);

  const rowEl = await screen.findByTestId("cron-job-row");
  expect(rowEl.textContent).toContain("Success - 1 of 25 unreadable");

  fireEvent.click(screen.getByRole("button", { name: /view/i }));

  const panel = await screen.findByText(/Job Details: Dispute stamp sweep/);
  const dialog = panel.parentElement?.parentElement as HTMLElement;
  await waitFor(() => expect(dialog.textContent).toContain("Success - 1 of 25 unreadable"));
});

it("says failed and nothing else on the row, and keeps the count for the panel", async () => {
  // "Failed - 25 of 25 unreadable" repeats what the word already says, and a failed
  // badge is failed. The number belongs where someone has gone to look, because a
  // failure that read nothing is not the same failure as one that read everything.
  const row = withDetails({ asked: 25, failed: 25 }, "Failed");
  const fetchMock = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all"))
      return jsonOk({
        success: true,
        data: {
          jobs: [row],
          pagination: { currentPage: 1, totalPages: 1, totalItems: 1, itemsPerPage: 10, hasNext: false, hasPrev: false },
          stats: { total: 1, active: 1, successful: 0, failed: 1, running: 0, pending: 0, categories: {} },
          recordFailures: { rows: [], readError: null },
        },
      });
    if (url === "/admin/api/cron-jobs/stats") return jsonOk(statsResponse);
    if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
    if (url.startsWith("/admin/api/cron-jobs/details/"))
      return jsonOk({ success: true, data: { job: row, executionHistory: [], recentLogs: [], performance: {} } });
    return jsonOk(healthy);
  });
  (global as any).fetch = fetchMock;

  render(<CronJobsPage />);

  const rowEl = await screen.findByTestId("cron-job-row");
  expect(rowEl.textContent).toContain("Failed");
  expect(rowEl.textContent).not.toContain("unreadable");

  fireEvent.click(screen.getByRole("button", { name: /view/i }));

  const heading = await screen.findByText(/Job Details: Dispute stamp sweep/);
  const dialog = heading.parentElement?.parentElement as HTMLElement;
  await waitFor(() => expect(dialog.textContent).toContain("Failed - 25 of 25 unreadable"));
});

it("lists a run that could not be recorded, with the fields that were dropped", async () => {
  mockFetch(
    {
      rows: [{ jobId: "case_sweep", at: "2026-12-06T15:05:00.000Z", status: "Failed", droppedKeys: ["redisError", "startedAt"] }],
      readError: null,
    },
    { "order-service": healthy, "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const panel = await screen.findByTestId("record-failures");
  expect(panel.textContent).toContain("case_sweep");
  expect(panel.textContent).toContain("Failed");
  // The dropped fields are named, not summarised: "redisError was dropped" is
  // still a row that says the record was lost.
  expect(panel.textContent).toContain("redisError, startedAt");
});

it("shows a broken read as a broken read, not as an empty list", async () => {
  mockFetch(
    { rows: [], readError: "mongo is down" },
    { "order-service": healthy, "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const failedRead = await screen.findByTestId("record-failures-read-error");
  expect(failedRead.textContent).toContain("could not be read");
  expect(failedRead.textContent).toContain("mongo is down");
  expect(screen.queryByTestId("record-failures-empty")).toBeNull();
});

it("says no runs have failed to record only when the read worked", async () => {
  mockFetch(
    { rows: [], readError: null },
    { "order-service": healthy, "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  expect(await screen.findByTestId("record-failures-empty")).toBeTruthy();
  expect(screen.queryByTestId("record-failures-read-error")).toBeNull();
});

// The counter has no other reader: if this line goes, the number is written
// nowhere anyone can see, which is observability that is not there.
it("displays each service's own record-write failures since boot", async () => {
  mockFetch(
    { rows: [], readError: null },
    {
      "order-service": { jobRecordHealth: { writeFailures: 3, lastWriteFailure: { at: "2026-12-06T15:05:00.000Z", jobId: "case_sweep", error: "redis is down" } } },
      "product-service": healthy,
      "seller-service": healthy,
    }
  );

  render(<CronJobsPage />);

  const line = await screen.findByTestId("record-health");
  expect(line.textContent).toContain("order-service 3");
  expect(line.textContent).toContain("last case_sweep");
  expect(line.textContent).toContain("product-service 0");
});

it("marks a service whose health could not be read instead of showing it as zero failures", async () => {
  mockFetch(
    { rows: [], readError: null },
    { "order-service": "down", "product-service": "not ok", "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const line = await screen.findByTestId("record-health");
  await waitFor(() => expect(line.textContent).toContain("order-service unavailable"));
  expect(line.textContent).toContain("product-service unavailable (health answered 502)");
  expect(line.textContent).toContain("seller-service 0");
});

// The reviewer's four: where the panel sits, that an unreadable service is not
// read as a number, that a long dropped-key list is capped, and that a row
// without a job id does not look like a job named "unknown job".
it("sits below the job table, not between the filters and it", async () => {
  mockFetch(
    { rows: [{ jobId: "case_sweep", at: "2026-12-06T15:05:00.000Z", status: "Failed", droppedKeys: [] }], readError: null },
    { "order-service": healthy, "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const panel = await screen.findByTestId("record-failures");
  const table = screen.getAllByRole("table")[0];
  // DOCUMENT_POSITION_FOLLOWING: the panel comes after the job table.
  expect(table.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("caps the dropped-key list and keeps the whole list on the row", async () => {
  mockFetch(
    {
      rows: [
        {
          jobId: "case_sweep",
          at: "2026-12-06T15:05:00.000Z",
          status: "Failed",
          droppedKeys: ["redisError", "startedAt", "durationMs", "status", "error", "details"],
        },
      ],
      readError: null,
    },
    { "order-service": healthy, "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const panel = await screen.findByTestId("record-failures");
  expect(panel.textContent).toContain("redisError, startedAt, durationMs");
  expect(panel.textContent).not.toContain("error, details");

  // The rest is a real control, not a title attribute: a button that opens it in
  // place, by tap or by keyboard.
  const more = screen.getByRole("button", { name: /and 3 more/ });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(more);
  expect(panel.textContent).toContain("redisError, startedAt, durationMs, status, error, details");
  const fewer = screen.getByRole("button", { name: /show fewer/ });
  expect(fewer.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(fewer);
  expect(panel.textContent).not.toContain("error, details");
});

it("sets a service that did not answer apart from the counts", async () => {
  mockFetch(
    { rows: [], readError: null },
    { "order-service": "down", "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const line = await screen.findByTestId("record-health");
  const unavailable = Array.from(line.querySelectorAll("span")).find((el) =>
    el.textContent?.includes("order-service unavailable")
  );
  // Not the same size, weight and colour as the numbers beside it.
  expect(String(unavailable?.className).split(/\s+/)).toContain("font-semibold");
  expect(String(unavailable?.className).split(/\s+/)).toContain("text-red-700");
});

it("does not render a missing job id as a job called unknown job", async () => {
  mockFetch(
    { rows: [{ jobId: null, at: "2026-12-06T15:05:00.000Z", status: null, droppedKeys: [] }], readError: null },
    { "order-service": healthy, "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const panel = await screen.findByTestId("record-failures");
  expect(panel.textContent).not.toContain("unknown job");
  expect(panel.textContent).toContain("job id not recorded");
});

// The separator is a middle dot, not the escape for one: as JSX children the
// escape is printed literally, so the line read "0 u00b7 product-service 3".
it("separates the services with a real middle dot", async () => {
  mockFetch(
    { rows: [], readError: null },
    { "order-service": healthy, "product-service": healthy, "seller-service": healthy }
  );

  render(<CronJobsPage />);

  const line = await screen.findByTestId("record-health");
  expect(line.textContent).toContain("\u00b7");
  expect(line.textContent).not.toContain("u00b7");
});

// The date a row prints. This page built `${day}/${month}/${year} ${hh}:${mm}:${ss}` from the
// reader's own clock, so 2026-12-10T22:50:24Z printed "10/12/2026 22:50:24" - a day early, in a
// shape a month-first reader reads as 12 October - while every other admin surface prints the
// marketplace's day and clock.
it("prints a run's day and clock the way every other admin surface prints them", async () => {
  serve([{ ...job, lastRun: "2026-12-10T22:50:24Z" }]);

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  // 22:50 UTC on 10 December is 00:50 on 11 December in Cairo, which is the marketplace's zone.
  expect(row.textContent).toContain("11 Dec 2026, 00:50");
  expect(row.textContent).not.toContain("10/12/2026");
  expect(row.textContent).not.toContain("22:50:24");
});

it("still says Never for a job that has not run", async () => {
  // The word is not a formatting failure: it is the answer for a job with no last run, and it
  // has to survive the formatter change.
  serve([{ ...job, lastRun: null }]);

  render(<CronJobsPage />);

  const row = await screen.findByTestId("cron-job-row");
  expect(row.textContent).toContain("Never");
});

/**
 * @jest-environment jsdom
 */
// Row 2104, the screen end: an unreadable last run rendered as Pending / Never.
//
// The controller's word is only half the defect. `formatDate(null)` prints "Never" for a job that
// has never run, and an outage reached the page as exactly that null - so the page answered "has
// not run yet" about a job it could not read, on the page that exists to show those jobs. These
// assert what the screen says: the row's own word, the cell that must not claim Never, and the
// empty table that must not claim an empty fleet.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

import CronJobsPage from "../../apps/admin-ui/src/app/dashboard/cron-jobs/page";

const jsonOk = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as any);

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

const serve = (data: Record<string, any>) => {
  const body = {
    success: true,
    data: {
      jobs: [],
      pagination: { currentPage: 1, totalPages: 1, totalItems: 0, itemsPerPage: 10, hasNext: false, hasPrev: false },
      stats: { total: 0, active: 0, successful: 0, failed: 0, running: 0, pending: 0, categories: {} },
      recordFailures: { rows: [], readError: null },
      ...data,
    },
  };
  (global as any).fetch = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all")) return jsonOk(body);
    if (url === "/admin/api/cron-jobs/stats") return jsonOk({ success: true, data: body.data.stats });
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

describe("a row whose last run could not be read", () => {
  it("says Unreadable and Unknown, and never Never", async () => {
    serve({
      jobs: [
        {
          ...job,
          status: "Unreadable",
          lastRun: null,
          readError: "Connection is closed.",
        },
      ],
    });

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-job-row")).toBeTruthy());
    const row = screen.getByTestId("cron-job-row");
    expect(row.textContent).toContain("Unreadable");
    // The cell that used to answer for the read: a job that has never run prints Never, and a
    // job that could not be read prints Unknown. The two are different facts about the job.
    expect(row.textContent).toContain("Unknown");
    expect(row.textContent).not.toContain("Never");
    // Not filed under Pending: the word the outage used to borrow.
    expect(row.textContent).not.toContain("Pending");
  });

  it("still says Never for a job that genuinely has never run", async () => {
    serve({ jobs: [{ ...job, status: "Pending", lastRun: null }] });

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-job-row")).toBeTruthy());
    const row = screen.getByTestId("cron-job-row");
    expect(row.textContent).toContain("Pending");
    expect(row.textContent).toContain("Never");
    expect(row.textContent).not.toContain("Unknown");
  });
});

describe("a job list that could not be read", () => {
  it("says the list could not be read instead of No cron jobs found", async () => {
    serve({
      jobs: [],
      readError: "the job registry could not be read (Connection is closed.)",
    });

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-jobs-empty")).toBeTruthy());
    const empty = screen.getByTestId("cron-jobs-empty");
    // The headline ends in a colon: without it the reasons run into it as one sentence, which is
    // what the frame at 390 showed - a stutter rather than a cause.
    expect(empty.textContent).toContain("The cron job list could not be read:");
    expect(empty.textContent).toContain("the job registry could not be read");
    expect(empty.textContent).not.toContain("No cron jobs found");
    // Said outside the table, and the table is not drawn at all. Inside it the sentence was a
    // `colSpan={7}` cell as wide as the table, so `text-center` pushed it right inside a region a
    // phone cannot show at once and the end - the part that carries the distinction - was clipped
    // (row 2104).
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("still says No cron jobs found when the list was read and is genuinely empty", async () => {
    serve({ jobs: [], readError: null });

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-jobs-empty")).toBeTruthy());
    expect(screen.getByTestId("cron-jobs-empty").textContent).toContain("No cron jobs found");
  });

  it("says the rows are not the whole fleet when one of the two reads failed", async () => {
    serve({
      jobs: [job],
      readError: "the recorded-run index could not be read (Connection is closed.)",
    });

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-jobs-partial-read")).toBeTruthy());
    const banner = screen.getByTestId("cron-jobs-partial-read");
    expect(banner.textContent).toContain("not the whole fleet");
    // The rows that were readable are still there: a partial read is shown, not hidden.
    expect(screen.getByTestId("cron-job-row")).toBeTruthy();
  });
});

// Row 01MB1TRNRV5: a job that ran and lost the record of that run is not Pending.
describe("a row whose recorded run key is gone", () => {
  it("reads Missing, and never Pending", async () => {
    serve({ jobs: [{ ...job, status: "Missing", lastRun: null }] });

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-job-row")).toBeTruthy());
    const row = screen.getByTestId("cron-job-row");
    expect(row.textContent).toContain("Missing");
    expect(row.textContent).not.toContain("Pending");
    // The cell must not claim the job never ran: the index says it did and its record is gone.
    expect(row.textContent).toContain("Record lost");
    expect(row.textContent).not.toContain("Never");
  });

  it("offers Missing in the status filter, because a word the filter does not know cannot be found", async () => {
    serve({ jobs: [{ ...job, status: "Missing", lastRun: null }] });

    render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-job-row")).toBeTruthy());
    const options = Array.from(document.querySelectorAll("option")).map((option) => option.textContent);
    expect(options).toContain("Missing");
  });
});

// Row 01MB1VT9X3: the cards counted a list that could not be read and printed 0 for it.
describe("the cards above the table when the list could not be read", () => {
  const cardValue = (container: HTMLElement, stat: string) =>
    container.querySelector(`[data-stat="${stat}"]`)?.nextElementSibling?.textContent;

  it("reads Unknown rather than 0 when the list's read failed", async () => {
    serve({
      jobs: [],
      readError: "the job registry could not be read (Connection is closed.)",
    });

    const { container } = render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-stats-unreadable")).toBeTruthy());
    // Every card, not only Total: a fleet that could not be read has no successful or failed jobs
    // either, and 0 in those cards is the same claim as 0 in Total.
    for (const stat of ["Total", "Successful", "Failed", "Running", "Overdue"]) {
      expect(cardValue(container, stat)).toBe("Unknown");
    }
    expect(screen.getByTestId("cron-stats-unreadable").textContent).toContain("could not be read");
  });

  it("takes the failure from the stats answer too, because that is where the counts come from", async () => {
    // The two answers come from two requests. A stats read that failed while the list read worked
    // is the case where the cards alone are wrong, so the page must read the field off both.
    const stats = { total: 0, active: 0, successful: 0, failed: 0, running: 0, pending: 0, overdue: 0, categories: {},
      readError: "the recorded-run index could not be read (Command timed out)" };
    (global as any).fetch = jest.fn((url: string) => {
      if (url.startsWith("/admin/api/cron-jobs/all")) {
        return jsonOk({
          success: true,
          data: {
            jobs: [],
            pagination: { currentPage: 1, totalPages: 1, totalItems: 0, itemsPerPage: 10, hasNext: false, hasPrev: false },
            recordFailures: { rows: [], readError: null },
            readError: null,
          },
        });
      }
      if (url === "/admin/api/cron-jobs/stats") return jsonOk({ success: true, data: stats });
      if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
      return jsonOk({ jobRecordHealth: { writeFailures: 0, lastWriteFailure: null } });
    });

    const { container } = render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-stats-unreadable")).toBeTruthy());
    expect(cardValue(container, "Total")).toBe("Unknown");
  });

  it("still prints the numbers when both reads worked, including a true zero", async () => {
    serve({ jobs: [], readError: null });

    const { container } = render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-jobs-empty")).toBeTruthy());
    expect(cardValue(container, "Total")).toBe("0");
    expect(screen.queryByTestId("cron-stats-unreadable")).toBeNull();
  });
});

// The other half of the cards row: the API names a registry entry that did not parse, and a fleet
// missing a service's jobs is not a fleet the cards can count.
describe("a registry entry that did not parse", () => {
  const cardValue = (container: HTMLElement, stat: string) =>
    container.querySelector(`[data-stat="${stat}"]`)?.nextElementSibling?.textContent;

  it("names the service and stops the cards counting a list that lost its jobs", async () => {
    serve({
      jobs: [job],
      readError: null,
      unparsed: ["order-service"],
    });

    const { container } = render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-registry-unparsed")).toBeTruthy());
    const notice = screen.getByTestId("cron-registry-unparsed");
    expect(notice.textContent).toContain("order-service");
    expect(notice.textContent).toContain("could not be parsed");
    expect(notice.textContent).toContain("not");
    // The rows that were read are still shown: this is a partial fleet, not a failed read.
    expect(screen.getByTestId("cron-job-row")).toBeTruthy();
    expect(cardValue(container, "Total")).toBe("Unknown");
    // A dropped entry is not a failed read, so the page must not say the list could not be read.
    expect(screen.queryByTestId("cron-stats-unreadable")).toBeNull();
  });

  it("says nothing about parsing when every entry parsed", async () => {
    serve({ jobs: [job], readError: null });

    const { container } = render(<CronJobsPage />);

    await waitFor(() => expect(screen.getByTestId("cron-job-row")).toBeTruthy());
    expect(screen.queryByTestId("cron-registry-unparsed")).toBeNull();
    expect(cardValue(container, "Total")).not.toBe("Unknown");
  });
});

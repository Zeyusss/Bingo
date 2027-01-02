/**
 * @jest-environment jsdom
 */
// The Help modal's Filtering section listed five words while the control offered six, and the Job
// Status section beside it defined a state the list did not name. A reader who trusts the help goes
// looking for a filter that is not there, and a reader who meets a Missing row has no sentence
// telling them what it means - so the two sections of one modal disagreed with the control between
// them.
//
// The pin reads the option list out of the rendered control and the list out of the sentence, and
// compares them as sets in both directions: a missing option and an extra option each red. The first
// version of this case asserted containment against the whole paragraph, and the paragraph mentions
// Missing and Unreadable again in its last sentence - so deleting Missing from the list, the exact
// drift the pull exists to stop, stayed green. A case that cannot fail is worse than no case.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

import CronJobsPage from "../../apps/admin-ui/src/app/dashboard/cron-jobs/page";

const jsonOk = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as any);

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  (global as any).fetch = jest.fn((url: string) => {
    if (url.startsWith("/admin/api/cron-jobs/all")) {
      return jsonOk({
        success: true,
        data: {
          jobs: [],
          pagination: { currentPage: 1, totalPages: 1, totalItems: 0, itemsPerPage: 10, hasNext: false, hasPrev: false },
          stats: { total: 0, active: 0, successful: 0, failed: 0, running: 0, pending: 0, overdue: 0, categories: {} },
          recordFailures: { rows: [], readError: null },
          readError: null,
        },
      });
    }
    if (url === "/admin/api/cron-jobs/stats") {
      return jsonOk({ success: true, data: { total: 0, active: 0, successful: 0, failed: 0, running: 0, pending: 0, overdue: 0, categories: {} } });
    }
    if (url === "/admin/api/cron-jobs/categories") return jsonOk({ success: true, data: [] });
    return jsonOk({ jobRecordHealth: { writeFailures: 0, lastWriteFailure: null } });
  });
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

const openHelp = async () => {
  render(<CronJobsPage />);
  await waitFor(() => expect(screen.getByTestId("cron-jobs-empty")).toBeTruthy());
  fireEvent.click(screen.getByText("Help"));
  await waitFor(() => expect(screen.getByText(/Filter by status/)).toBeTruthy());
};

describe("the cron page's help names what the control offers", () => {
  it("names exactly the status options the control offers, in both directions", async () => {
    await openHelp();

    const offered = Array.from(document.querySelectorAll('select option'))
      .map((option) => option.textContent?.trim() ?? "")
      .filter((label) => label && label !== "All Status" && label !== "All Categories");

    const filtering = screen.getByText(/Filter by status/).textContent ?? "";
    const listed = /Filter by status \(([^)]*)\)/.exec(filtering)?.[1];
    expect(listed).toBeTruthy();
    const named = (listed ?? "")
      .split(",")
      .map((word) => word.trim())
      .filter(Boolean);

    expect(offered.length).toBeGreaterThan(0);
    // Both directions, as sets: an option the sentence leaves out, and a word the sentence names
    // that the control does not offer.
    expect([...named].sort()).toEqual([...offered].sort());
  });

  it("says what Missing and Unreadable mean, so an empty table over live counts reads right", async () => {
    await openHelp();

    const filtering = screen.getByText(/Filter by status/).textContent ?? "";
    expect(filtering).toContain("Missing and Unreadable are not verdicts on the job");
    expect(filtering).toContain("the platform lost the data it would need to judge one");
  });

  it("defines both lost-data states in the Job Status section, not only one", async () => {
    await openHelp();

    const status = screen.getByText(/^Success: Job completed successfully/).textContent ?? "";
    expect(status).toContain("Missing:");
    expect(status).toContain("Unreadable:");
  });
});

/**
 * @jest-environment jsdom
 */
// The queue's own answer to a record it could not read, on the screen.
//
// The route no longer answers 409 for the page: it answers the rows it could read and names the ones
// it could not. A name that only reaches the log is the same missing case with better manners, so
// what these cases pin is the screen - the record is printed above the list, and the empty state
// cannot claim the queue is clean while one is standing there unreadable.
import React from "react";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    put: jest.fn(),
  },
}));

import CasesQueuePage from "../../apps/admin-ui/src/app/dashboard/cases/page";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

const openCase = {
  id: "case-2",
  orderId: "order-dddddd",
  userId: "user-eeeeee",
  shopId: "shop-ffffff",
  status: "open",
  type: "not_received",
  openedAt: hoursAgo(2),
  adminRequestDueAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
  sellerAnsweredAt: null,
  sellerMessagedAt: null,
  decidedAt: null,
};

// The route's own sentence, as `caseUnreadableMessage` writes it for an admin: it names the case,
// the field and the value that is stored. The page prints it unchanged.
const SENTENCE =
  'Case case-bad could not be read: its "chargebackLostAt" holds "2026-12-12T13:10:51.014Z", ' +
  "which this record cannot convert. It has to be repaired in the database, then recorded in the " +
  "unreadable cases panel on the Cases to decide page in the dashboard. Retrying will not clear it.";

// The page reads twice: the queue, and the unreadable cases the sweep reported (the panel below the
// table). The double answers by URL, so the panel is never handed the queue's payload.
const respondWith = (payload: Record<string, any>) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).startsWith("/order/api/cases/unreadable")) {
      return { data: { incidents: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } } };
    }
    return { data: payload };
  });

const mount = async () => {
  render(React.createElement(CasesQueuePage));
  await waitFor(() => expect(screen.queryByText("Reading the queue...")).toBeNull());
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("prints the record it could not read above the rows it could", async () => {
  respondWith({
    cases: [openCase],
    unreadable: [{ id: "case-bad", message: SENTENCE }],
    page: 1,
    total: 2,
    totalPages: 1,
  });
  await mount();

  expect(screen.getByText("A case on this page could not be read")).toBeTruthy();
  expect(screen.getByText(SENTENCE)).toBeTruthy();
  // And the queue still does its work: the readable row is drawn beside it.
  expect(screen.getByText("Open, with the admin")).toBeTruthy();
});

it("does not say the queue is empty while a record is unreadable", async () => {
  respondWith({
    cases: [],
    unreadable: [{ id: "case-bad", message: SENTENCE }],
    page: 1,
    total: 1,
    totalPages: 1,
  });
  await mount();

  // The failure this replaces: an empty list under a heading that says nothing is waiting, with the
  // case that could not be read nowhere on the screen.
  expect(screen.queryByText("No case is waiting on a decision.")).toBeNull();
  expect(screen.getByText(SENTENCE)).toBeTruthy();
  expect(screen.getByText("No readable case on this page.")).toBeTruthy();
});

it("does not draw the last answer's unreadable record beside a failed read", async () => {
  respondWith({
    cases: [openCase],
    unreadable: [{ id: "case-bad", message: SENTENCE }],
    page: 1,
    total: 2,
    totalPages: 1,
  });
  await mount();
  expect(screen.getByText(SENTENCE)).toBeTruthy();

  getMock.mockRejectedValue({ response: { data: { message: "The cases could not be read." } } });
  // Two controls say Refresh on this page: the queue's own toolbar button and the one inside
  // UnreadableCasesPanel. This case retries the queue's read, so it takes the toolbar's - which is
  // the first in document order, because the panel renders at the end of the page.
  fireEvent.click(screen.getAllByRole("button", { name: /refresh/i })[0]);

  await waitFor(() => expect(screen.getAllByText("The cases could not be read.").length).toBeGreaterThan(0));
  // A failed read says nothing about which records were unreadable, so the names go with the rows.
  expect(screen.queryByText(SENTENCE)).toBeNull();
  expect(screen.queryByText("A case on this page could not be read")).toBeNull();
});

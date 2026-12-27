/**
 * @jest-environment jsdom
 */
// The cases queue, rendered.
//
// The endpoint behind this page has existed all along and no screen called it, so the
// things asserted here are the ones a person needs from the first list that does: the
// two states the queue is for, whose turn each row is on, whether the seller answered,
// and a link that reaches the order. The last case is the one that matters most: a
// decided case is not this list's work, and a row that says "decided" in a list headed
// "waiting on a decision" costs an admin a second look.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { hrefIsServed } from "@packages/utils/spec-tree";
import { join } from "path";

const ADMIN_APP = join(__dirname, "../../apps/admin-ui/src/app");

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
import { caseFreezeCell, isUndecidedCase, sellerAnsweredCell, sellerClockCell } from "../../apps/admin-ui/src/utils/case-words";

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const hoursAhead = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const awaitingSeller = {
  id: "case-1",
  orderId: "order-aaaaaa",
  userId: "user-bbbbbb",
  shopId: "shop-cccccc",
  status: "awaiting_seller",
  type: "damaged",
  openedAt: hoursAgo(72),
  adminRequestAt: hoursAgo(53),
  adminRequestDueAt: hoursAgo(5),
  sellerAnsweredAt: null,
  sellerMessagedAt: null,
  decidedAt: null,
};

const openCase = {
  id: "case-2",
  orderId: "order-dddddd",
  userId: "user-eeeeee",
  shopId: "shop-ffffff",
  status: "open",
  type: "not_received",
  openedAt: hoursAgo(2),
  adminRequestAt: hoursAgo(1),
  adminRequestDueAt: hoursAhead(6),
  sellerAnsweredAt: null,
  sellerMessagedAt: hoursAgo(0.5),
  decidedAt: null,
};

// A decided case, arriving in the same payload. The route asks for the two undecided
// states only, and this row proves the screen does not trust the answer to be that.
const decidedCase = {
  id: "case-3",
  orderId: "order-999999",
  userId: "user-999999",
  shopId: "shop-999999",
  status: "decided",
  type: "other",
  openedAt: hoursAgo(90),
  decidedAt: hoursAgo(10),
  decisionOutcome: "full_refund",
};

// The page reads twice now: the queue, and the unreadable cases the sweep reported (the panel below
// the table). Answering both with the queue's payload would make the panel read the queue, so the
// double answers by URL, and an unexpected URL is an empty answer rather than the queue's.
const respondWith = (cases: any[], total = cases.length) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).startsWith("/order/api/cases/unreadable")) {
      return { data: { incidents: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } } };
    }
    return { data: { cases, page: 1, total, totalPages: Math.max(1, Math.ceil(total / 20)) } };
  });

const queueCalls = () => getMock.mock.calls.filter(([url]) => String(url).startsWith("/order/api/cases?"));

const mount = async () => {
  render(React.createElement(CasesQueuePage));
  await waitFor(() => expect(screen.queryByText("Reading the queue...")).toBeNull());
};

describe("the cases queue", () => {
  it("asks the route for the two undecided states and nothing else", async () => {
    respondWith([awaitingSeller]);
    await mount();
    // The queue's own read, not whichever read fired first: the panel's read is a different question.
    expect(queueCalls().map(([url]) => url)).toEqual([
      "/order/api/cases?status=open,awaiting_seller&page=1&limit=20",
    ]);
  });

  it("says whose turn each row is on", async () => {
    respondWith([awaitingSeller, openCase]);
    await mount();

    // The state, in words rather than the database's spelling.
    expect(screen.getByText("Waiting on the seller")).toBeTruthy();
    expect(screen.getByText("Open, with the admin")).toBeTruthy();
    expect(screen.getByText("Arrived damaged")).toBeTruthy();
    expect(screen.getByText("Never arrived")).toBeTruthy();

    // The seller's clock: one that ran out, one still running.
    expect(screen.getByText("Ran out 5 hours ago")).toBeTruthy();
    expect(screen.getByText(/^Seller has [56] h left$/)).toBeTruthy();

    // And whether the seller answered. A message is not an answer.
    expect(screen.getByText("No answer yet")).toBeTruthy();
    expect(screen.getByText(/Wrote in .*, no answer/)).toBeTruthy();
  });

  it("links the row to the order, which is where a case is read and decided", async () => {
    respondWith([awaitingSeller]);
    await mount();

    const links = screen
      .getAllByRole("link")
      .filter((link) => link.getAttribute("href") === "/order/order-aaaaaa");
    // The id in the first column and the action at the end of the row: both reach the
    // same order, and neither is the only way in.
    expect(links.length).toBe(2);
    // Both reach the order page this app serves, which the literal alone cannot say.
    expect(hrefIsServed(ADMIN_APP, links[0].getAttribute("href"))).toBe(true);
    expect(screen.getByText("Open the case")).toBeTruthy();
  });

  it("does not draw a decided case, even when one arrives", async () => {
    respondWith([awaitingSeller, decidedCase]);
    await mount();

    expect(screen.queryByText("Decided")).toBeNull();
    expect(
      screen.getAllByRole("link").filter((link) => link.getAttribute("href") === "/order/order-999999")
    ).toHaveLength(0);
    // The row that is this list's work is still there.
    expect(screen.getByText("Waiting on the seller")).toBeTruthy();
  });

  it("says the queue is empty rather than drawing a table with no rows", async () => {
    respondWith([]);
    await mount();
    expect(screen.getByText("No case is waiting on a decision.")).toBeTruthy();
  });

  it("prints no count and no page number while the read has not answered", async () => {
    // A pending read. The table says it is reading, and the footer must say nothing about how many
    // cases are waiting: `total` is zero until an answer writes it, so a zero here is a claim about
    // money decisions over a queue nobody has read. The panel's own read answers, so the only
    // reading state on the page is the queue's.
    getMock.mockImplementation((url: string) =>
      String(url).startsWith("/order/api/cases/unreadable")
        ? Promise.resolve({ data: { incidents: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 1 } } })
        : new Promise(() => {}),
    );
    render(React.createElement(CasesQueuePage));
    await waitFor(() => expect(screen.getByText("Reading the queue...")).toBeTruthy());

    expect(screen.queryByText(/cases waiting$/)).toBeNull();
    expect(screen.queryByText(/^Page \d+ of \d+$/)).toBeNull();
  });

  it("gives a failed read its own state, with no count and no page number", async () => {
    getMock.mockRejectedValue({ response: { data: { message: "The cases could not be listed." } } });
    render(React.createElement(CasesQueuePage));
    await waitFor(() => expect(screen.getByText("The queue could not be read")).toBeTruthy());

    expect(screen.getAllByText("The cases could not be listed.").length).toBeGreaterThanOrEqual(1);
    // The reading sentence is gone with the read, and nothing claims a count. The table is gone
    // too: a failed read has no rows to head, and the assertions below would pass over an empty
    // table that was still drawn, which is the shape this cut replaced.
    expect(screen.queryByText("Reading the queue...")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText(/cases waiting$/)).toBeNull();
    expect(screen.queryByText(/^Page \d+ of \d+$/)).toBeNull();
  });

  it("prints the count and the page number once the read answers", async () => {
    // The other direction: the gate must not hide a count it has earned.
    respondWith([awaitingSeller, openCase]);
    await mount();

    expect(screen.getByText("2 cases waiting")).toBeTruthy();
    expect(screen.getByText("Page 1 of 1")).toBeTruthy();
  });

  it("prints the route's own words when the read fails", async () => {
    getMock.mockRejectedValue({ response: { data: { message: "The cases could not be listed." } } });
    await mount();
    // Both reads fail in this fixture, and each says so in its own place: the queue's sentence belongs
    // to the queue, the panel's to the panel. What must not happen is the queue showing an empty list,
    // which would read as "nothing is waiting".
    expect(screen.getAllByText("The cases could not be listed.").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("No case is waiting on a decision.")).toBeNull();
  });
});

describe("the words a case is described in", () => {
  it("does not call a seller's message an answer", () => {
    expect(sellerAnsweredCell({ sellerMessagedAt: hoursAgo(2) })).toContain("no answer");
    expect(sellerAnsweredCell({ sellerAnsweredAt: hoursAgo(2) })).toContain("Answered");
    expect(sellerAnsweredCell({})).toBe("No answer yet");
  });

  it("says which clock is running", () => {
    expect(sellerClockCell({ adminRequestDueAt: hoursAhead(3) })).toContain("left");
    expect(sellerClockCell({ adminRequestDueAt: hoursAgo(3) })).toContain("Ran out");
    expect(sellerClockCell({})).toBe("No request sent yet");
  });

  it("keeps a decided case out of the undecided list", () => {
    expect(isUndecidedCase({ status: "open" })).toBe(true);
    expect(isUndecidedCase({ status: "awaiting_seller" })).toBe(true);
    expect(isUndecidedCase({ status: "decided" })).toBe(false);
    // The row says open but carries a decision: the decision is the fact that decides.
    expect(isUndecidedCase({ status: "open", decidedAt: hoursAgo(1) })).toBe(false);
  });
});

describe("a case whose money another case holds", () => {
  it("says which case holds the order", () => {
    expect(caseFreezeCell({ heldByAnotherCaseId: "case-A" })).toBe("Held by case case-A");
  });

  it("says nothing on a row where the freeze is ordinary or absent", () => {
    // Both directions, because a cell that printed on every row would pass a
    // one-direction pin and tell an admin nothing.
    expect(caseFreezeCell({ heldByAnotherCaseId: null })).toBe("");
    expect(caseFreezeCell({})).toBe("");
  });

  it("prints the sentence on the held row and nothing on the row beside it", async () => {
    respondWith([{ ...openCase, id: "case-B", heldByAnotherCaseId: "case-A" }, awaitingSeller]);
    await mount();

    expect(screen.getByText("Held by case case-A")).toBeTruthy();
    // The other row is an ordinary case: it must not gain the sentence.
    expect(screen.getAllByText(/Held by case /)).toHaveLength(1);
  });
});

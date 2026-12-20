/**
 * @jest-environment jsdom
 */
// Row 1311, measured rather than assumed.
//
// The row said nothing in the admin app renders case events. That was not true by the time I read
// it: the panel has drawn the case's log since before this cut ("What has happened on this case"),
// through `eventWords` in `utils/case-words.ts`, and `completion_refused` already has a word there -
// "The order could not be completed" - with the writer putting the reason in the event's note. The
// half that was missing is the empty stream: `{events.length > 0 && ...}` rendered nothing, so a case
// with no events and a log this build could not draw looked identical.
//
// So this spec does two things: it pins the refusal the row was about, on the panel, and it pins the
// sentence that now stands in place of an empty section.
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => getMock(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

const decidedCase = {
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 50000,
  refundOwedMinor: 50000,
  decidedAt: "2026-12-09T06:00:00.000Z",
};

// What case-decision.ts writes when the money stayed with the seller and the order did not complete.
const completionRefused = {
  id: "ev-1",
  at: "2026-12-09T06:00:05.000Z",
  actorType: "system",
  kind: "completion_refused",
  note: "The decision kept the money, so the sale stands and this order should have completed. It did not: the parcel is still with the courier. The order is left as it was.",
};

const draw = async (events: any[]) => {
  getMock.mockResolvedValue({
    data: {
      case: decidedCase,
      events,
      refundSettledMinor: null,
      refundSettledBaseMinor: null,
      orderRefundStatus: "refunded",
      // The panel's own decided marker: the reopen block renders for a decided case, and this one
      // carries the route's refusal.
      reopen: { available: false, refusal: { message: "This case cannot be reopened." } },
    },
  });
  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("What has happened on this case")).toBeTruthy());
};

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("shows a refused completion on the case, with the reason, and the case still decided", async () => {
  await draw([completionRefused]);

  // The word `case-words.ts` already defines for the kind - not a label invented here.
  expect(screen.getByText("The order could not be completed")).toBeTruthy();
  // The reason the writer put in the note.
  expect(document.body.textContent).toContain("the parcel is still with the courier");
  // And the decision stands: a refused completion does not undo it. The panel's own decided
  // marker is the reopen block, which renders for a decided case and not otherwise.
  expect(screen.getByText("This case is decided")).toBeTruthy();
  expect(screen.queryByTestId("case-log-empty")).toBeNull();
});

it("says the log is empty rather than drawing nothing", async () => {
  await draw([]);

  expect(screen.getByTestId("case-log-empty")).toBeTruthy();
  expect(screen.getByTestId("case-log-empty").textContent).toContain("no events on record");
});

// The buyer's order-support payload must never invite a second case over a case that
// exists, whatever state that case is in.
//
// Two live orders carried `order_cases.status = "awaiting_admin"` - a status nothing in
// this tree writes - and the payload's query filtered on a list of four statuses, so both
// rows were invisible and both orders answered `action: "report"`. The list was a copy of
// the case model's own list, kept beside it by hand.
//
// The property this file holds is not "awaiting_admin is handled". It is: a row whose
// status the model does not name is still a case, so the buyer is shown the case and never
// offered the report button, and the state the payload carries is one the page can print
// without asserting where the case is.
const caseRow = { current: null as null | { status: string; openedAt: Date } };
const helpRequest = { current: null as null | { createdAt: Date; type: string; caseOpenedAt: Date | null; sellerNotifiedAt: Date | null; caseUnlockedAt: Date | null } };

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    help_requests: { findFirst: jest.fn(async () => helpRequest.current) },
    order_cases: {
      aggregateRaw: jest.fn(async () =>
        caseRow.current === null
          ? null
          : [{ status: caseRow.current.status, openedAt: { $date: caseRow.current.openedAt.toISOString() } }],
      ),
    },
  },
}));

import { readBuyerOrderSupport } from "../../apps/order-service/src/utils/order-support";
import { CASE_STATUSES } from "../../apps/order-service/src/utils/case-rules";

const order = {
  id: "6a1b2c3d4e5f60718293a4b5",
  deliveryStatus: "Delivered",
  deliveredAt: new Date("2026-12-06T09:00:00Z"),
  createdAt: new Date("2026-12-01T09:00:00Z"),
  paymentMethod: "Credit Card",
};
const delivered = { deliveryStatus: "Delivered", problemOpen: false } as any;
const openedAt = new Date("2026-12-08T10:00:00Z");

const read = () => readBuyerOrderSupport(order as any, delivered, 14, false);

// The payload's report window is measured against the clock: `caseWindowClosesAt` ends it at the
// end of its last day in Cairo, so this fixture - delivered 2026-12-06 with a fourteen-day window -
// closed at 2026-12-20T22:00:00Z. The case passed at 21:53Z and failed at 22:04Z on that date, and
// would fail forever after, because a fixed delivery date plus a window measured from `Date.now()`
// is a case with an expiry date. The clock is pinned inside the window instead, so these cases test
// the rule rather than the calendar.
const NOW = new Date("2026-12-08T12:00:00Z");

beforeEach(() => {
  jest.spyOn(Date, "now").mockReturnValue(NOW.getTime());
  caseRow.current = null;
  helpRequest.current = null;
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("answers a case in a state the model does not name with the case, never with the report button", async () => {
  caseRow.current = { status: "awaiting_admin", openedAt };
  const support = await read();
  expect(support.action).toBe("view_case");
  // The state the page prints is the catch-all, not the raw status and not a guess at
  // where the case is.
  expect(support.caseState).toBe("in_review");
  expect(support.reportedAt).toBe(openedAt.toISOString());
});

it("keeps the named states on their own names", async () => {
  for (const status of CASE_STATUSES) {
    caseRow.current = { status, openedAt };
    helpRequest.current = {
      createdAt: openedAt, type: "damaged", caseOpenedAt: openedAt,
      sellerNotifiedAt: openedAt, caseUnlockedAt: null,
    };
    const support = await read();
    // Every status the model can hold is shown as the case it is - never `report`.
    expect(support.action).not.toBe("report");
    expect(support.caseState).toBe(status);
  }
});

it("still offers the report button when there is no case at all", async () => {
  // The other side of the property: the cut must not turn every order into a case link.
  const support = await read();
  expect(support.action).toBe("report");
  expect(support.caseState).toBeNull();
});

it("treats a decided case with no request as a case, not an invitation to report", async () => {
  caseRow.current = { status: "decided", openedAt };
  const support = await read();
  expect(support.action).not.toBe("report");
});

// The refusal, in the words of the function that would refuse the case.
//
// The page's "message the seller" arm used to name one cause for six and printed the
// delivery-date sentence on states that had a delivery date. It cannot tell them apart on its
// own: the payload carried no reason, so the sentence and the route that refuses came from two
// different places. These cases are the payload's half of that fix.
describe("the refusal the payload carries", () => {
  it("carries the cancelled sentence for a cancelled order", async () => {
    const support = await readBuyerOrderSupport(
      { ...order, status: "Cancelled" } as any,
      { deliveryStatus: "Cancelled", problemOpen: false } as any,
      14,
      false,
    );
    expect(support.reasonSentence).toBe("This order was cancelled, so there is nothing to claim for.");
  });

  it("carries nothing when there is no refusal to report", async () => {
    const support = await read();
    // Absent rather than an empty string: the page reads a missing field as "nothing to say",
    // which is also what a build that predates the field sends.
    expect(support.reasonSentence ?? null).toBeNull();
  });
});

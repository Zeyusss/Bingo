/**
 * @jest-environment jsdom
 */
// Recording a refund from this panel used to leave the money cell reading "Unprovable"
// for good. The decision's own response comes back before the provider's confirmation
// writes the order's settled marker, and the panel re-read once, immediately, and never
// asked again - so it caught the order a few milliseconds early and kept that answer.
// The sentence underneath said the refund was recorded with a figure, and the cell above
// it said the figure could not be priced, until the admin navigated away.
//
// These cases drive the click rather than rendering a decided case with a marker already
// on it: a test set up that way passes both before and after the change.
import React from "react";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
    put: jest.fn(),
  },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const DECIDED_AT = "2026-12-11T11:00:00.000Z";
const SETTLED_AT = "2026-12-11T11:00:00.026Z";

const openCase = () => ({
  id: "case-1",
  status: "open",
  refundStatus: "pending",
  decisionAmountMinor: null,
  decidedAt: null,
});

// The order as the panel sees it between the decision's response and the provider's
// confirmation: the case is decided and the order reads pending, with a settle stamp
// newer than the decision and no settled figure behind it. That is the shape
// caseHandRefundPrice refuses to price.
const decidedNotSettled = () => ({
  case: {
    id: "case-1",
    status: "decided",
    refundStatus: "pending",
    decisionAmountMinor: 8000,
    decidedAt: DECIDED_AT,
  },
  refundSettledMinor: 0,
  refundSettledBaseMinor: null,
  refundSettledAt: SETTLED_AT,
  orderRefundStatus: "pending",
});

// After the provider's confirmation: the decision's cap was written with no settled figure
// behind it, so the base is zero and the whole decision has moved since it was made.
const decidedAndSettled = () => ({
  ...decidedNotSettled(),
  refundSettledMinor: 8000,
  refundSettledBaseMinor: 0,
});

const panel = () =>
  render(
    React.createElement(CaseRefundPanel, {
      orderId: "o1",
      orderRef: "o1",
      orderStatus: "Paid",
      orderTotalMinor: 8000,
      orderRefundedMinor: 0,
      orderLines: [],
    })
  );

// Mount, then click the two controls that record a full refund.
const recordFullRefund = async () => {
  panel();
  const open = await screen.findByRole("button", { name: /^Refund .* to the buyer$/ });
  fireEvent.click(open);
  const confirm = await screen.findByRole("button", { name: /^Yes, refund/ });
  fireEvent.click(confirm);
};

const moneyCell = () => document.querySelectorAll("dd")[0];

it("shows the figure once the provider writes it, instead of resting on Unprovable", async () => {
  let reads = 0;
  getMock.mockImplementation(() => {
    reads += 1;
    // Mount, then the read the panel makes straight after the decision, then the one
    // that arrives after the marker lands.
    if (reads === 1) return Promise.resolve({ data: { case: openCase(), refundSettledMinor: null, refundSettledBaseMinor: null } });
    if (reads === 2) return Promise.resolve({ data: decidedNotSettled() });
    return Promise.resolve({ data: decidedAndSettled() });
  });
  postMock.mockResolvedValue({ data: { ok: true } });

  await recordFullRefund();

  // Priced, not refused: the provider has returned the whole decision, which is the
  // state this panel already knows how to render. Before the fix the cell read
  // "Unprovable" here and stayed there.
  await waitFor(() => expect(moneyCell()?.textContent).toBe("No hand payout"), { timeout: 4000 });
  expect(moneyCell()?.textContent).not.toBe("Not on record");
  expect(reads).toBe(3);
});

it("says the figure is not in yet when the bound runs out, not Unprovable", async () => {
  let reads = 0;
  getMock.mockImplementation(() => {
    reads += 1;
    if (reads === 1) return Promise.resolve({ data: { case: openCase(), refundSettledMinor: null, refundSettledBaseMinor: null } });
    return Promise.resolve({ data: decidedNotSettled() });
  });
  postMock.mockResolvedValue({ data: { ok: true } });

  await recordFullRefund();

  await waitFor(() => expect(moneyCell()?.textContent).toBe("Not in yet"), { timeout: 4000 });
  expect(moneyCell()?.textContent).not.toBe("Not on record");
  // Bounded: one read on mount, then the panel's fixed number of attempts, and it stops.
  expect(reads).toBe(6);
});

// The other unprovable shape, and the one this fix must not absorb: the order reads
// refunded with nothing settled behind it. That is a row no later read can price, so the
// screen says so once and stops - it must not promise a figure that is on its way.
const decidedRefundedNoMarker = () => ({
  case: {
    id: "case-1",
    status: "decided",
    refundStatus: "refunded",
    decisionAmountMinor: 8000,
    decidedAt: DECIDED_AT,
  },
  refundSettledMinor: 0,
  refundSettledBaseMinor: null,
  refundSettledAt: null,
  orderRefundStatus: "refunded",
});

it("keeps the no-record cell for a row no later read can price, and stops asking at once", async () => {
  let reads = 0;
  getMock.mockImplementation(() => {
    reads += 1;
    if (reads === 1) return Promise.resolve({ data: { case: openCase(), refundSettledMinor: null, refundSettledBaseMinor: null } });
    return Promise.resolve({ data: decidedRefundedNoMarker() });
  });
  postMock.mockResolvedValue({ data: { ok: true } });

  await recordFullRefund();

  await waitFor(() => expect(moneyCell()?.textContent).toBe("Not on record"), { timeout: 4000 });
  // Mount, the re-read that answers "this cannot be priced", and no more: asking again
  // cannot change this row, and the sentence about a provider confirmation would be false.
  expect(reads).toBe(2);
  expect(screen.queryByText(/has not confirmed the figure/)).toBeNull();
});

// The hand-payout shape of the same question, and the one this panel got wrong in a way no
// other case could see: the CASE on a hand payout reads `manual_pending` and never
// `refunded`, so a panel that prices from the case's word cannot reach the arm that prices a
// completed refund. The order is the row the money lives on, and the settle route prices from
// it; the panel now reads the same field.
const handCaseOrderRefunded = (markerMinor: number) => ({
  case: {
    id: "case-1",
    status: "decided",
    refundStatus: "manual_pending",
    decisionAmountMinor: 30000,
    decidedAt: DECIDED_AT,
  },
  refundSettledMinor: markerMinor,
  refundSettledBaseMinor: null,
  refundSettledAt: SETTLED_AT,
  orderRefundStatus: "refunded",
});

it("prices a hand-payout case from the order's refund, so the part still owed is a figure", async () => {
  // 200.00 returned on a refunded order against a 300.00 decision with no base recorded:
  // 100.00 is still owed by hand. Priced from the case's `manual_pending` this row reads
  // Unprovable, which is how the panel came to tell a person nothing was owed.
  let reads = 0;
  getMock.mockImplementation(() => {
    reads += 1;
    if (reads === 1) return Promise.resolve({ data: { case: openCase(), refundSettledMinor: null, refundSettledBaseMinor: null } });
    return Promise.resolve({ data: handCaseOrderRefunded(20000) });
  });
  postMock.mockResolvedValue({ data: { ok: true } });

  await recordFullRefund();

  await waitFor(() => expect(moneyCell()?.textContent).toBe("100.00 EGP"), { timeout: 4000 });
  // Priced on the first re-read, so the panel has nothing to wait for. The beat is longer
  // than the panel's own re-ask interval: without it the count below would be taken while
  // the panel was still asleep and would read the same on a panel that kept asking.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(reads).toBe(2);
});

it("stops at once on a hand-payout case whose order reads refunded with no marker behind it", async () => {
  // The other side of the same field: nothing says how much money moved, so no later read
  // can price it. Classified from the case's word this shape looked transient, and the panel
  // asked five times and then said the figure was not in yet.
  let reads = 0;
  getMock.mockImplementation(() => {
    reads += 1;
    if (reads === 1) return Promise.resolve({ data: { case: openCase(), refundSettledMinor: null, refundSettledBaseMinor: null } });
    return Promise.resolve({ data: handCaseOrderRefunded(0) });
  });
  postMock.mockResolvedValue({ data: { ok: true } });

  await recordFullRefund();

  await waitFor(() => expect(moneyCell()?.textContent).toBe("Not on record"), { timeout: 4000 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(reads).toBe(2);
  expect(screen.queryByText(/has not confirmed the figure/)).toBeNull();
});

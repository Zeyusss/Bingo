/**
 * @jest-environment jsdom
 */
// Row 1302, the panel half. A case that could not be paid by hand had no control
// anywhere in the dashboard: the decision route was live and nothing called it, so
// the only way to close one was curl.
//
// What these cases prove: the two closes are offered, each puts its own sentence in
// front of the person pressing it, the no-refund click posts the decision and the
// panel then shows what the close did to the order. What they do not prove: that the
// route itself closes the case - that is the order service's own suite.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

import React from "react";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

const http = axiosInstance as any;
const openCase = {
  id: "case-1",
  orderId: "order-1",
  status: "open",
  refundStatus: null,
  decidedAt: null,
  decisionAmountMinor: null,
  refundOwedMinor: null,
};

const caseResponse = (row: any, stamp: any = null) => ({
  data: { case: row, handPayoutBlocked: null, orderStamp: stamp },
});

beforeEach(() => {
  jest.clearAllMocks();
  http.get.mockResolvedValue(caseResponse(openCase));
  http.post.mockResolvedValue({ data: { ok: true } });
});
afterEach(cleanup);

const mount = (orderStatus?: string) =>
  render(
    React.createElement(CaseRefundPanel, {
      orderId: "order-1",
      orderRef: "Order #1",
      orderStatus,
    })
  );

it("offers both closes that pay nobody", async () => {
  mount("pending_payment");
  await screen.findByRole("button", { name: /close with no refund/i });
  expect(screen.getByRole("button", { name: /close as a replacement/i })).toBeTruthy();
  // The two refunding outcomes are deliberately absent: they are refused in exactly
  // the states this panel exists for, and the settle route owns the money-moving one.
  expect(screen.queryByRole("button", { name: /full refund/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /partial refund/i })).toBeNull();
});

it("puts the money sentence in front of a no-refund close on an order awaiting payment", async () => {
  mount("pending_payment");
  fireEvent.click(await screen.findByRole("button", { name: /close with no refund/i }));

  const warning = screen.getByText(/money stays with the seller/i);
  expect(warning.textContent).toMatch(/sale stands/i);
  expect(warning.textContent).toMatch(/stock is taken/i);
  expect(warning.textContent).toMatch(/reconciliation queue/i);
  // The click does not pay the seller. completeOrders writes no seller ledger row.
  expect(warning.textContent).not.toMatch(/seller is paid/i);
});

it("keeps the close quiet on a status where nothing moves", async () => {
  mount("Refunded");
  fireEvent.click(await screen.findByRole("button", { name: /close with no refund/i }));

  expect(screen.getByText(/left exactly as it is/i)).toBeTruthy();
  expect(screen.queryByText(/stock is taken/i)).toBeNull();
});

it("never dresses a replacement in the payment warning", async () => {
  mount("pending_payment");
  fireEvent.click(await screen.findByRole("button", { name: /close as a replacement/i }));

  expect(screen.getByText(/buyer is owed a replacement/i)).toBeTruthy();
  expect(screen.queryByText(/stock is taken/i)).toBeNull();
});

it("posts the decision, re-reads the case, and shows the stamp the close left", async () => {
  http.get
    .mockResolvedValueOnce(caseResponse(openCase))
    .mockResolvedValueOnce(
      caseResponse(
        { ...openCase, status: "decided", decidedAt: "2026-12-09T00:00:00.000Z" },
        { status: "pending_payment", reconciliationKind: "completion_refused" }
      )
    );

  mount("pending_payment");
  fireEvent.click(await screen.findByRole("button", { name: /close with no refund/i }));
  fireEvent.click(screen.getByRole("button", { name: /yes, close the case/i }));

  await waitFor(() =>
    expect(http.post).toHaveBeenCalledWith("/order/api/cases/case-1/decision", {
      outcome: "no_refund",
    })
  );
  await screen.findByText(/stamped for the reconciliation queue/i);
  // The case was re-read after the close, not left as it was before the click.
  expect(http.get).toHaveBeenCalledTimes(2);
});

it("says the server's refusal rather than pretending the case closed", async () => {
  http.post.mockRejectedValue({
    response: { status: 409, data: { message: "The case is already decided." } },
  });

  mount("pending_payment");
  fireEvent.click(await screen.findByRole("button", { name: /close with no refund/i }));
  fireEvent.click(screen.getByRole("button", { name: /yes, close the case/i }));

  await screen.findByText(/the case is already decided/i);
});

it("offers no close on a case that is already decided", async () => {
  http.get.mockResolvedValue(
    caseResponse({ ...openCase, status: "decided", decidedAt: "2026-12-09T00:00:00.000Z" })
  );

  mount("Paid");
  // Wait for the panel to have rendered its case: asserting absence before that proves
  // nothing, because the loading state also has no close button. On a decided case the cell
  // holds the refund's state, so its label says so.
  await screen.findByText(/refund state/i);
  expect(screen.queryByRole("button", { name: /close with no refund/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /close as a replacement/i })).toBeNull();
});

// Commit 2: reopen on the decided case, and the refusals said before the click.
const decided = { ...openCase, status: "decided", decidedAt: "2026-12-09T08:00:00Z" };
const withReopen = (reopen: any, stamp: any = null) => ({
  data: { case: decided, handPayoutBlocked: null, orderStamp: stamp, reopen },
});

describe("reopen on a decided case", () => {
  it("offers reopen with the sentence that says it does not undo the decision", async () => {
    http.get.mockResolvedValue(withReopen({ available: true, refusal: null }));
    mount("paid");
    fireEvent.click(await screen.findByRole("button", { name: /reopen this case/i }));
    expect(screen.getByText(/does not undo the first decision/i)).toBeTruthy();
    // No close controls on a decided case: they would always refuse.
    expect(screen.queryByRole("button", { name: /close with no refund/i })).toBeNull();
  });

  it("does not offer reopen on an open case", async () => {
    http.get.mockResolvedValue(caseResponse(openCase));
    mount("paid");
    // Wait for the panel to render its case before asserting an absence.
    await screen.findByText(/case state/i);
    expect(screen.queryByRole("button", { name: /reopen/i })).toBeNull();
    expect(screen.queryByText(/this case is decided/i)).toBeNull();
  });

  it("does not offer reopen on an open case even if the server sent an available answer", async () => {
    http.get.mockResolvedValue({
      data: { case: openCase, handPayoutBlocked: null, orderStamp: null, reopen: { available: true, refusal: null } },
    });
    mount("paid");
    await screen.findByText(/case state/i);
    expect(screen.queryByRole("button", { name: /reopen/i })).toBeNull();
  });

  it.each([
    ["CASE_MONEY_OUT", "Money has already gone back on this order, so this case cannot be reopened. A reversal has to happen first."],
    ["CASE_EARNING_UNKNOWN", "The seller's earning for this order could not be found, so nothing says what re-holding it would take back."],
    ["CASE_SELLER_DEBT", "The seller's wallet holds EGP 10.00 of the EGP 50.00 this order's earning would take back, so it would put the wallet into debt."],
  ])("says %s on the control and offers no button that would fail", async (code, message) => {
    http.get.mockResolvedValue(withReopen({ available: false, refusal: { code, message } }));
    mount("paid");
    expect(await screen.findByText(message, { exact: false })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /reopen/i })).toBeNull();
  });

  it("posts the reopen, re-reads, and says what the order carries now", async () => {
    http.get
      .mockResolvedValueOnce(withReopen({ available: true, refusal: null }))
      .mockResolvedValueOnce({
        data: {
          case: { ...openCase, status: "open" },
          handPayoutBlocked: null,
          orderStamp: { status: "paid", needsReconciliationAt: "2026-12-09T08:01:00Z", reconciliationKind: "completion_refused" },
          reopen: null,
        },
      });
    mount("paid");
    fireEvent.click(await screen.findByRole("button", { name: /reopen this case/i }));
    fireEvent.click(screen.getByRole("button", { name: /yes, reopen the case/i }));
    await waitFor(() => expect(http.post).toHaveBeenCalledWith("/order/api/cases/case-1/reopen", {}));
    expect(await screen.findByText(/still carries a reconciliation stamp/i)).toBeTruthy();
    expect(screen.getByText(/the case is now open/i)).toBeTruthy();
  });
});

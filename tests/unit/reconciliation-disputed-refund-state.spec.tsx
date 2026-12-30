/**
 * @jest-environment jsdom
 */
// A disputed order on the reconciliation queue screen.
//
// "disputed" is the bank's decision about the same money: the chargeback handler
// writes it on every order of the payment intent that has no refund on it, and a
// refund issued under it pays the buyer while the bank takes the money back too.
// The service that clears these rows already treats it as a refund decision on
// the order, but this screen kept its own copy of that list without it, so an
// order under chargeback drew the "Complete order" button - the one control that
// delivers goods for money the buyer has had returned.
//
// The screen now reads the service's list, so the two answers to "is a refund
// already on this order" cannot drift apart again.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { DEFAULT_RECONCILIATION_REASON, DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { REFUND_DECIDED_STATES } from "@packages/utils/order-status";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";
import { recordRefusalForQueue } from "../../apps/order-service/src/utils/reconciliation-money";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 487,
  paymentMethod: "card",
    // Both columns the queue selects, null because no refund is recorded: a fixture
  // that omits them is a shape the server does not send, and the screen reads absence
  // as a figure it could not read.
  refundedMinor: null,
  refundSettledMinor: null,
needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

// The server sends the refusal with each row (row 2233); the fixture goes through the server's own
// function so the sentence under test is the one production sends.
const respondWith = (orders: any[], total = orders.length) =>
  http.get.mockResolvedValue({
    data: {
      success: true,
      orders: orders.map((order) => ({ ...order, recordRefusal: recordRefusalForQueue(order) })),
      total,
      totalPages: Math.max(1, Math.ceil(total / 20)),
    },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("an order the bank is taking the money back on", () => {
  it("does not offer to complete it, and says it is under dispute instead", async () => {
    respondWith([row({ refundStatus: "disputed", refundedMinor: 0 })]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Under dispute")).toBeTruthy());
    // No refund has been recorded on a chargeback row, so the cell must not say
    // one is.
    expect(screen.queryByText("Refund on record")).toBeNull();
    // The clear route refuses a completion under a dispute, so the button that
    // offers one is a control whose only answer is a refusal.
    expect(screen.queryByText("Complete order")).toBeNull();
  });

  it("explains the refusal by the dispute, not by an amount nobody recorded", async () => {
    respondWith([row({ refundStatus: "disputed", refundedMinor: 0 })]);
    render(<ReconciliationQueuePage />);

    const label = await waitFor(() => screen.getByText("Under dispute"));
    const why = label.parentElement?.textContent ?? "";
    expect(why).toMatch(/dispute/i);
    // The other four states refuse a close for want of an amount. Saying that on
    // a chargeback row sends the operator to record an amount that changes nothing.
    expect(why).not.toMatch(/amount is not recorded/i);
  });

  it("still explains a manual refund's refusal by the amount it does not know", async () => {
    respondWith([row({ refundStatus: "manual_pending", refundedMinor: 0 })]);
    render(<ReconciliationQueuePage />);

    const label = await waitFor(() => screen.getByText("Refund on record"));
    // The server's sentence names the state the row is in and the condition the route reads, and
    // it does not send the operator to record an amount that would change nothing (row 2233).
    const why = label.parentElement?.textContent ?? "";
    expect(why).toMatch(/manual_pending/);
    expect(why).toMatch(/only when the payment provider confirms the whole order came back/i);
    expect(why).not.toMatch(/amount is not recorded/i);
  });

  it("still offers to complete an order with no refund on it at all", async () => {
    respondWith([row({ refundStatus: null, refundedMinor: 0 })]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Complete order")).toBeTruthy());
    expect(screen.queryByText("Refund on record")).toBeNull();
  });
});

describe("the list the screen decides with", () => {
  const root = join(__dirname, "..", "..");
  const page = readFileSync(
    join(root, "apps/admin-ui/src/app/dashboard/reconciliation/page.tsx"),
    "utf8",
  );

  it("is the service's list, so a state added there reaches this screen", () => {
    expect(REFUND_DECIDED_STATES).toContain("disputed");
    expect(page).toContain('from "@packages/utils/order-status"');
    expect(page).toContain("REFUND_DECIDED_STATES");
    // A second copy of the list is a second answer to the same question.
    expect(page).not.toMatch(/REFUND_STATES\s*=\s*\[/);
  });
});

describe("a cancelled order under a chargeback, with a refund committed and no case", () => {
  const cancelled = () =>
    row({
      status: "cancelled",
      refundStatus: null,
      refundedMinor: 320000,
      refundSettledMinor: 0,
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      reconciliationKind: "dispute",
      openCaseId: null,
    });

  it("does not name a case the order does not have, and says the queue cannot close it", async () => {
    // The row was filed on a circle: this sentence named "the case on the order page" and the order
    // had none, so the only thing it told a person to open did not exist. The clear action was named
    // in its place, and that was the second circle: the clear completes a stamped order through a
    // claim that matches the writer's statuses and nothing else, and a cancelled order is in neither
    // of them, so the route refuses that control instead of closing the row. What is left is true -
    // nothing here closes the row, and a person has to decide it.
    respondWith([cancelled()]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Refund committed, not paid out")).toBeTruthy());
    expect(screen.queryByText(/The case on the order page/)).toBeNull();
    expect(screen.queryByText(/clear action here closes the row/)).toBeNull();
    expect(screen.getByText(/clear action does not take it either/)).toBeTruthy();
    expect(screen.getByText(/The queue cannot close this row, so it needs a person/)).toBeTruthy();
    // No control, because the only one this screen has presses the route that refuses this row.
    expect(screen.queryByText("Clear the stamp")).toBeNull();
  });

  it("still names the case where the order has one, and offers no clear control", async () => {
    // The button belongs to the branch that says there is no case to ask on. On a row that has a
    // case the sentence sends a person there, and a clear control beside it would take the row off
    // the queue with no loss recorded - answering by button the question this cut does not decide.
    respondWith([{ ...cancelled(), openCaseId: "case_01HZX9" }]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Refund committed, not paid out")).toBeTruthy());
    expect(screen.getByText(/The case on the order page/)).toBeTruthy();
    expect(screen.queryByText("Clear the stamp")).toBeNull();
  });
});

describe("an abandoned order under a chargeback, with a refund committed and no case", () => {
  it("names the clear action as what closes the row, and offers it", async () => {
    // The one shape this control is for, and the condition the sentence now shares with it: a
    // status the claim takes, no case to ask on, and a chargeback close that refuses because the
    // order is not Paid. Move the status to Cancelled and the control goes with the sentence.
    respondWith([
      row({
        status: "abandoned",
        refundStatus: null,
        refundedMinor: 320000,
        refundSettledMinor: 0,
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
        reconciliationKind: "dispute",
        openCaseId: null,
      }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Refund committed, not paid out")).toBeTruthy());
    expect(screen.getByText(/clear action here closes the row/)).toBeTruthy();
    expect(screen.getByText("Clear the stamp")).toBeTruthy();
  });
});

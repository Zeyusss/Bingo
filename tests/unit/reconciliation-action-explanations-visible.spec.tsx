/**
 * @jest-environment jsdom
 */
// Rows 1058 and 1059, on the reconciliation queue's row actions.
//
// 1058: Record chargeback loss, Close as refunded and Complete order were drawn
// with the same class string and the same AlertTriangle, so the one that writes
// money off to the bank was not heavier than the routine one.
// 1059: every explanation was a title= attribute, which a touch screen never
// shows and a keyboard cannot reach.
//
// Both are asserted on the rendered output: the sentence has to be in the
// document as text, and the write-off has to be the only filled action. With the
// change reverted the first case fails on the missing sentence and the second on
// the missing fill.
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import {
  DEFAULT_RECONCILIATION_REASON,
  DISPUTE_RECONCILIATION_REASON,
} from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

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

const respondWith = (orders: any[]) =>
  http.get.mockResolvedValue({
    data: { success: true, orders, total: orders.length, totalPages: 1 },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("keeps each action's explanation on the page, not in a title", async () => {
  respondWith([
    row({ id: "ord_01HZX9CLEAN1" }),
    row({ id: "ord_01HZX9REFUND", refundStatus: "refunded", refundedMinor: 48700, refundSettledMinor: 48700 }),
    row({
      id: "ord_01HZX9DISPUT",
      status: "Paid",
      refundStatus: "disputed",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    }),
  ]);
  render(<ReconciliationQueuePage />);

  // The routine completion says what it does, in text.
  const complete = await waitFor(() => screen.getByRole("button", { name: "Complete order" }));
  expect(screen.getByText(/asks the payment provider first.*closed as Cancelled, not completed.*checks the units again and, if they are back, completes the order/)).toBeTruthy();
  expect(complete.getAttribute("title")).toBeNull();

  const close = screen.getByRole("button", { name: "Close as refunded" });
  expect(screen.getByText(/Nothing is completed and no money is moved/)).toBeTruthy();
  expect(close.getAttribute("title")).toBeNull();

  const writeOff = screen.getByRole("button", { name: "Record chargeback loss" });
  expect(screen.getByText(/the order keeps its status, its stock and its refunded amount/)).toBeTruthy();
  expect(writeOff.getAttribute("title")).toBeNull();

  // Each button names its own sentence. Without this, removing aria-describedby fails nothing.
  const describedText = (button: HTMLElement) => {
    const id = button.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    return document.getElementById(id as string)?.textContent ?? "";
  };
  expect(describedText(complete)).toMatch(/asks the payment provider first.*closed as Cancelled, not completed.*checks the units again and, if they are back, completes the order/);
  expect(describedText(close)).toMatch(/Nothing is completed and no money is moved/);
  expect(describedText(writeOff)).toMatch(/the order keeps its status, its stock and its refunded amount/);
  expect(describedText(writeOff)).toMatch(/This order is held until that is recorded\./);
});

it("says why a partly refunded order is not closed", async () => {
  respondWith([row({ id: "ord_01HZX9PARTSEN", refundedMinor: 10000, refundSettledMinor: 10000, total: 487 })]);
  render(<ReconciliationQueuePage />);

  const label = await waitFor(() => screen.getByText("Refunded in part"));
  // Scoped to the label's own wrapper: the page header carries the tail of this
  // sentence, so a page-wide match finds two elements.
  expect(
    within(label.parentElement as HTMLElement).getByText(/closing it would say the buyer got all of it back/),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close as refunded" })).toBeNull();
});

it("draws the write-off heavier than the two actions that move nothing", async () => {
  respondWith([
    row({ id: "ord_01HZX9CLEAN1" }),
    row({
      id: "ord_01HZX9DISPUT",
      status: "Paid",
      refundStatus: "disputed",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    }),
  ]);
  render(<ReconciliationQueuePage />);

  const writeOff = await waitFor(() => screen.getByRole("button", { name: "Record chargeback loss" }));
  const complete = screen.getByRole("button", { name: "Complete order" });

  // A filled, saturated control against a quiet outline.
  expect(String(writeOff.className).split(/\s+/)).toContain("bg-red-600");
  expect(complete.className).not.toContain("bg-red-600");
  expect(String(complete.className).split(/\s+/)).toContain("border-gray-300");
});

it("says a lost-chargeback row's reason once, in the action cell, not also in the Order column", async () => {
  respondWith([
    row({
      id: "ord_01HZX9DISPUT",
      status: "Paid",
      refundStatus: "disputed",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    }),
  ]);
  render(<ReconciliationQueuePage />);

  await waitFor(() => screen.getByRole("button", { name: "Record chargeback loss" }));
  expect(screen.queryByText(DISPUTE_RECONCILIATION_REASON)).toBeNull();
  expect(screen.getAllByText(/the order keeps its status, its stock and its refunded amount/)).toHaveLength(1);
});

it("keeps a dispute stamp's own reason on a row the loss action does not apply to", async () => {
  respondWith([
    row({
      id: "ord_01HZX9NOTPAID",
      status: "Cancelled",
      refundStatus: "disputed",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    }),
  ]);
  render(<ReconciliationQueuePage />);

  await waitFor(() => screen.getByText(DISPUTE_RECONCILIATION_REASON));
  expect(screen.queryByRole("button", { name: "Record chargeback loss" })).toBeNull();
});

it("draws the state label heavier than the sentence it introduces", async () => {
  respondWith([
    row({ id: "ord_01HZX9PARTIAL", refundedMinor: 10000, refundSettledMinor: 10000 }),
    row({ id: "ord_01HZX9ONREC1", refundStatus: "manual_pending" }),
  ]);
  render(<ReconciliationQueuePage />);

  const partial = await waitFor(() => screen.getByText("Refunded in part"));
  const onRecord = screen.getByText("Refund on record");
  for (const label of [partial, onRecord]) {
    expect(String(label.className).split(/\s+/)).toContain("font-semibold");
    expect(String(label.className).split(/\s+/)).toContain("text-gray-900");
  }
});

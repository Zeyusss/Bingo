/**
 * @jest-environment jsdom
 */
// Row 1184, the queue screen. A row whose completion was refused carries a sentence that is
// the reason its action exists, so it belongs in the cell with the action rather than in the
// 106px Order column - the same treatment the lost-claim row already gets. The button keeps
// the label the route has, and names both blocks that describe it.
import { render, screen, cleanup, waitFor } from "@testing-library/react";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  DEFAULT_RECONCILIATION_REASON,
} from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "pending_payment",
  total: 487,
  paymentMethod: "card",
    // Both columns the queue selects, null because no refund is recorded: a fixture
  // that omits them is a shape the server does not send, and the screen reads absence
  // as a figure it could not read.
  refundedMinor: null,
  refundSettledMinor: null,
needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

const respondWith = (orders: any[]) =>
  http.get.mockResolvedValue({
    data: { success: true, orders, total: orders.length, totalPages: 1 },
  });

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("a row whose completion was refused, on the reconciliation queue", () => {
  it("says the sentence in the action cell, and offers the completion", async () => {
    respondWith([row()]);
    const { container } = render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Complete order")).toBeTruthy());
    expect(screen.getByText("The order did not complete")).toBeTruthy();
    // Said once: the Order column does not repeat it, which is the sliver this stops.
    expect(occurrences(container.textContent ?? "", COMPLETION_REFUSED_RECONCILIATION_REASON)).toBe(1);
  });

  it("names the sentence and the action's own note on the button", async () => {
    respondWith([row()]);
    const { container } = render(<ReconciliationQueuePage />);

    const button = await waitFor(() => screen.getByText("Complete order"));
    const describedBy = button.getAttribute("aria-describedby") ?? "";
    expect(describedBy.split(" ")).toEqual([
      "completion-refused-why-ord_01HZX9ABCDEFGH",
      "action-why-ord_01HZX9ABCDEFGH",
    ]);
    // Both ids exist and carry what they promise: the state, and what pressing does.
    const state = container.querySelector("#completion-refused-why-ord_01HZX9ABCDEFGH");
    const note = container.querySelector("#action-why-ord_01HZX9ABCDEFGH");
    expect(state?.textContent).toContain(COMPLETION_REFUSED_RECONCILIATION_REASON);
    expect(note?.textContent).toContain("asks the payment provider first");
  });

  it("leaves a row with the default reason exactly as it was", async () => {
    respondWith([row({ reconciliationReason: DEFAULT_RECONCILIATION_REASON })]);
    const { container } = render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Complete order")).toBeTruthy());
    expect(screen.queryByText("The order did not complete")).toBeNull();
    expect(occurrences(container.textContent ?? "", COMPLETION_REFUSED_RECONCILIATION_REASON)).toBe(0);
    const button = screen.getByText("Complete order");
    expect(button.getAttribute("aria-describedby")).toBe("action-why-ord_01HZX9ABCDEFGH");
  });
});

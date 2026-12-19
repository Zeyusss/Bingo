/**
 * @jest-environment jsdom
 */
// An absence printed as evidence. The expiry decisions screen showed its error card and, directly
// under it, "0 rows waiting for a person" in the header and a card reading "Nothing is waiting.
// Every order the expiry sweep could not settle has a decision recorded against it."
//
// The count was not zero because nothing was waiting; it was zero because the read failed. An
// operator who scrolled past the error - or who had learned to trust the header - concluded there
// was nothing to do.
//
// These cases pin the property rather than the words: a failed read must not render the empty
// state. Asserting the absence of one sentence would pass on a screen that prints a different empty
// message, so the cases key on the two cards' test ids and check both directions - the empty card
// absent, the unread card present - because a screen that rendered neither would satisfy the
// absence alone.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import {
  ReconciliationWorkQueue,
  type WorkItemRow,
} from "../../apps/admin-ui/src/app/dashboard/reconciliation-work/page";
import ReconciliationWorkPage from "../../apps/admin-ui/src/app/dashboard/reconciliation-work/page";

const http = axiosInstance as any;
const now = new Date("2026-12-09T02:00:00Z");

const row = (overrides: Partial<WorkItemRow> = {}): WorkItemRow => ({
  id: "wi_1",
  subjectId: "order_1",
  queue: "order_expiry",
  reasonCode: "payment_unconfirmed_at_expiry",
  ownerId: null,
  dueAt: "2026-12-09T01:00:00Z",
  createdAt: "2026-12-09T01:00:00Z",
  order: {
    id: "order_1",
    status: "pending_payment",
    total: 250,
    paymentMethod: "Credit Card",
    user: { id: "buyer_1", name: "Buyer One" },
    shop: { id: "shop_1", name: "Shop One" },
  },
  ...overrides,
});

const renderQueue = (items: WorkItemRow[], readFailed?: boolean, loading?: boolean) =>
  render(
    <ReconciliationWorkQueue
      items={items}
      now={now}
      readFailed={readFailed}
      loading={loading}
      onTake={jest.fn()}
      onDecide={jest.fn()}
    />,
  );

beforeEach(() => {
  jest.clearAllMocks();
});

describe("a queue that could not be read is not a queue that is empty", () => {
  it("shows the unread card, and not the empty one, when the read failed", () => {
    renderQueue([], true);
    expect(screen.queryByTestId("work-queue-empty")).toBeNull();
    expect(screen.getByTestId("work-queue-unread")).toBeTruthy();
  });

  it("still says nothing is waiting when the read succeeded and there is nothing", () => {
    // The other direction, and the reason the case above cannot pass by rendering nothing: a
    // successful empty read must keep the sentence that tells a person they are done.
    renderQueue([], false);
    expect(screen.queryByTestId("work-queue-unread")).toBeNull();
    expect(screen.getByTestId("work-queue-empty")).toBeTruthy();
  });

  it("waits for the read before it says the queue is empty", () => {
    // A read in flight has not succeeded, so it has not established that nothing is waiting. This is
    // the stretch the reviewer's probe caught: the first paint has an empty list and no answer yet.
    renderQueue([], false, true);
    expect(screen.queryByTestId("work-queue-empty")).toBeNull();
    expect(screen.queryByTestId("work-queue-unread")).toBeNull();
    expect(screen.getByTestId("work-queue-reading")).toBeTruthy();
  });

  it("says it is reading, not failed, while a retry is in flight after a failure", () => {
    // The precedence, pinned: both flags can be true at once during a retry, and the honest thing to
    // say then is that a read is happening rather than that the last one failed.
    renderQueue([], true, true);
    expect(screen.getByTestId("work-queue-reading")).toBeTruthy();
    expect(screen.queryByTestId("work-queue-unread")).toBeNull();
    expect(screen.queryByTestId("work-queue-empty")).toBeNull();
  });

  it("keeps the rows it already had rather than replacing them with either card", () => {
    // A failed refresh on a screen that has rows: the rows are the last thing that was read, and
    // the queue is not empty, so neither card belongs here.
    renderQueue([row()], true);
    expect(screen.queryByTestId("work-queue-empty")).toBeNull();
    expect(screen.queryByTestId("work-queue-unread")).toBeNull();
    expect(screen.getByText("order_1")).toBeTruthy();
  });
});

describe("the screen's header count follows the same rule", () => {
  it("prints no count when the read failed, and says why", async () => {
    http.get.mockRejectedValue({ response: { status: 500, data: { message: "The queue could not be read." } } });
    render(<ReconciliationWorkPage />);

    await waitFor(() => expect(screen.getByTestId("work-queue-count-unread")).toBeTruthy());
    // No number at all: `total` still holds whatever the last successful read left there, and
    // printing it is how a failed read became "0 rows waiting for a person".
    expect(screen.queryByTestId("work-queue-count")).toBeNull();
    expect(screen.queryByTestId("work-queue-empty")).toBeNull();
    expect(screen.getByTestId("work-queue-unread")).toBeTruthy();
  });

  it("prints no empty state while the read is still in flight", async () => {
    // The reviewer's probe: a read that never settles. The screen must not answer a question the
    // read has not answered yet, in either the card or the header.
    http.get.mockReturnValue(new Promise(() => {}));
    render(<ReconciliationWorkPage />);

    await waitFor(() => expect(screen.getByTestId("work-queue-count-reading")).toBeTruthy());
    expect(screen.queryByTestId("work-queue-empty")).toBeNull();
    expect(screen.queryByTestId("work-queue-count")).toBeNull();
    expect(screen.getByTestId("work-queue-reading")).toBeTruthy();
    expect(screen.queryByTestId("work-queue-unread")).toBeNull();
  });

  it("asks the server once per load, so the retrying is the interceptor's", async () => {
    // The toasts this screen shows on a 5xx come from the admin axios interceptor, one per failed
    // attempt, and the attempts are requestManager's retry budget rather than this page re-asking.
    // Pinned because the tempting "fix" for a stack of toasts is a retry option on the screen, and
    // the page already asks exactly once: a retry option here would change the budget of a caller
    // that never repeats itself.
    http.get.mockRejectedValue({ response: { status: 500, data: { message: "The queue could not be read." } } });
    render(<ReconciliationWorkPage />);

    await waitFor(() => expect(screen.getByTestId("work-queue-unread")).toBeTruthy());
    expect(http.get).toHaveBeenCalledTimes(1);
  });

  it("prints the count and the empty card when the read succeeded with nothing", async () => {
    http.get.mockResolvedValue({ data: { items: [], total: 0, totalPages: 1, held: { total: 0 } } });
    render(<ReconciliationWorkPage />);

    // Waiting on the card rather than on the count: the count is present during the read too, so
    // waiting on it would let this case assert the card before the read had finished.
    await waitFor(() => expect(screen.getByTestId("work-queue-empty")).toBeTruthy());
    expect(screen.getByTestId("work-queue-count").textContent).toContain("0 rows waiting for a person");
    expect(screen.queryByTestId("work-queue-count-unread")).toBeNull();
    expect(screen.queryByTestId("work-queue-count-reading")).toBeNull();
  });

  it("keeps the count when a decision fails, because that read did succeed", async () => {
    // The two states are apart on purpose: a decision that could not be recorded is an error on a
    // screen whose read worked, and the count above it is still a real count. Collapsing them into
    // one `error !== null` check would take the number away every time a write failed.
    http.get.mockResolvedValue({
      data: { items: [row()], total: 1, totalPages: 1, held: { total: 0 } },
    });
    http.post.mockRejectedValue({ response: { status: 500, data: { message: "That decision could not be recorded." } } });
    render(<ReconciliationWorkPage />);

    await waitFor(() => expect(screen.getByText("order_1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Record what the payment did" }));
    fireEvent.click(screen.getAllByRole("radio")[0]);
    fireEvent.change(screen.getByLabelText("What you found"), {
      target: { value: "Captured at the provider on 8 Dec; order left pending." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record decision" }));

    await waitFor(() =>
      expect(screen.getByText("That decision could not be recorded.")).toBeTruthy(),
    );
    expect(screen.getByTestId("work-queue-count").textContent).toContain("1 row waiting for a person");
    expect(screen.queryByTestId("work-queue-count-unread")).toBeNull();
  });
});

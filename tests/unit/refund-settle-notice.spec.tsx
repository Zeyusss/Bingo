/**
 * @jest-environment jsdom
 */
// Row 1274. A settle the route records with no money behind it read exactly like a real one.
//
// On a row with nothing left to send the route writes the status, skips the ledger row
// because the amount owed is zero, and answers 200 with that zero. The screen threw the
// answer away and said "Marked refunded. The order has left the queue." - the same sentence a
// person sees after a payout that did move money - so the only evidence that nothing was sent
// was a ledger row that was never written.
//
// These cases render the screen and assert the sentence a person actually reads after the
// click, for each shape the route can answer with: a real payout, a zero, the provider arm
// (which answers with the order's total, not with what the provider sent), and an answer that
// carried no figure at all.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import RefundsNeedingAttentionPage from "../../apps/admin-ui/src/app/dashboard/refunds/page";

const http = axiosInstance as any;

// A row a person can settle by hand, and the only row in the queue: the screen settles one
// row per click, so a second row would only add noise to the assertions.
const queueRow = {
  id: "order_1",
  status: "delivered",
  paymentMethod: "Cash on delivery",
  total: 300,
  refundStatus: "manual",
  refundOwedMinor: 20000,
  refundSettledMinor: 0,
  refundedMinor: 0,
  canSettle: true,
  settleKind: "pay_by_hand",
  refundAttempts: 1,
  refundLastAttemptAt: "2026-12-08T09:00:00.000Z",
  createdAt: "2026-12-08T09:00:00.000Z",
  user: { id: "buyer_1", name: "Buyer One" },
};

// The notice box is the page's own green strip, not the table: the table already prints
// "200.00 EGP" as the amount still owed, so a document-wide text match would pass on the row
// and never look at the sentence this row is about.
const noticeText = (container: HTMLElement): string =>
  container.querySelector('[data-testid="refund-settle-notice"]')?.textContent ?? "";

it("asks for the reference the route requires, and sends it, before anything is recorded", async () => {
  // Row 1442. This screen posted an empty body, so the route had nothing to tie the
  // payout to and now refuses one that carries no reference. The form is what makes
  // the queue usable again: the write waits for the reference, and the reference is
  // what the request carries.
  http.get.mockResolvedValue({ data: { orders: [queueRow], total: 1, totalPages: 1 } });
  http.post.mockResolvedValue({ data: { settled: true, amountMinor: 20000 } });
  render(<RefundsNeedingAttentionPage />);

  fireEvent.click(await screen.findByRole("button", { name: "Record a hand payout" }));
  // Nothing is posted by the click that opens the form.
  expect(http.post).not.toHaveBeenCalled();
  // A pay_by_hand row records a payout, so the write waits for the reference.
  expect((screen.getByRole("button", { name: "Record it" }) as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "  VF-9  " },
  });
  expect((screen.getByRole("button", { name: "Record it" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Record it" }));

  await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
  expect(http.post.mock.calls[0][0]).toContain("/order/api/admin-settle-refund/order_1");
  // Trimmed on the way out: a trailing space is a different key from the one on the
  // bank line, and the ledger row keeps what it is given.
  expect(http.post.mock.calls[0][1]).toEqual({ reference: "VF-9" });
});

it("gives the reference field a placeholder that fits inside it", () => {
  // The field is `sm:w-96` with `px-3`, so 334px of inner width in Poppins at 16px. The old
  // placeholder measured 508px against it and clipped at "for the", so the guidance was hidden
  // rather than shortened. jsdom does not lay out, so this pins the string the measurement chose;
  // the fit itself was measured in the app's compiled Tailwind at that width, and a longer string
  // fails here before it fails on a screen.
  http.get.mockResolvedValue({ data: { orders: [queueRow], total: 1, totalPages: 1 } });
  render(<RefundsNeedingAttentionPage />);
  return screen.findByRole("button", { name: "Record a hand payout" }).then(() => {
    fireEvent.click(screen.getByRole("button", { name: "Record a hand payout" }));
    const field = screen.getByLabelText(/Transfer or receipt reference/) as HTMLInputElement;
    expect(field.getAttribute("placeholder")).toBe("Bank, wallet or receipt it came from");
  });
});

const settleAndReadNotice = async (answer: unknown): Promise<string> => {
  http.get.mockResolvedValue({ data: { orders: [queueRow], total: 1, totalPages: 1 } });
  http.post.mockResolvedValue({ data: answer });
  const { container } = render(<RefundsNeedingAttentionPage />);
  const button = await screen.findByRole("button", { name: "Record a hand payout" });
  fireEvent.click(button);
  // Row 1442. The click opens the form that carries the reference; the write happens
  // from that form, because the route refuses a hand payout with no reference.
  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "VF-9" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Record it" }));
  await waitFor(() => expect(noticeText(container)).not.toBe(""));
  return noticeText(container);
};

beforeEach(() => {
  jest.spyOn(window, "confirm").mockReturnValue(true);
  http.get.mockReset();
  http.post.mockReset();
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("what the refunds queue says after a settle", () => {
  it("says a payout was recorded, and names the figure, when the route recorded one", async () => {
    const notice = await settleAndReadNotice({ settled: true, amountMinor: 20000 });
    expect(notice).toBe(
      "Marked refunded, 200.00 EGP recorded as paid back by hand. The order has left the queue.",
    );
  });

  it("says no payout was recorded, and no money was sent, when the route answered zero", async () => {
    const notice = await settleAndReadNotice({ settled: true, amountMinor: 0 });
    expect(notice).toBe(
      "Marked refunded, with no payout recorded: no money was sent from here. The order has left the queue.",
    );
    // The sentence a real payout gets must not be reachable from a zero answer: this is the
    // whole row, and a notice that reads "Marked refunded." and nothing else is that bug.
    expect(notice).not.toContain("0.00 EGP");
    expect(notice).not.toBe("Marked refunded. The order has left the queue.");
  });

  it("says the row closed on the chargeback loss, and claims neither a refund nor that it left", async () => {
    // Row 1298's arm. The route closes a row whose recorded loss covers the refund, answers
    // `closedAsChargebackLoss` with the figure the bank took, and sends no money. It also leaves
    // the order's own status alone on purpose, so a notice reading "Marked refunded ... The order
    // has left the queue" was wrong on both halves at once.
    // The screen prints the route's own sentence, read off the answer, rather than composing a
    // second copy of the same fact. The marker is the assertion: if this file ever restates the
    // route's wording, this case goes red instead of drifting quietly.
    const notice = await settleAndReadNotice({
      settled: true,
      amountMinor: 0,
      closedAsChargebackLoss: true,
      chargebackLossMinor: 20000,
      message: "THE ROUTE'S OWN SENTENCE",
    });
    expect(notice).toBe("THE ROUTE'S OWN SENTENCE");
    expect(notice).not.toContain("Marked refunded");
    expect(notice).not.toContain("left the queue");
  });

  it("still says the row closed when the answer carries the flag without a sentence", async () => {
    const notice = await settleAndReadNotice({
      settled: true,
      amountMinor: 0,
      closedAsChargebackLoss: true,
    });
    expect(notice).toBe(
      "Closed on the chargeback loss: nothing was sent from here and no refund is owed on this row.",
    );
  });

  it("carries no figure on the provider arm when the total is larger than what went back", async () => {
    // The provider sent 200.00 back on an order whose total is 480.00. The answer
    // carries the total and nothing about the refund, so a sentence naming 480.00
    // beside "had already refunded" reads as what the buyer got, and it is not.
    const notice = await settleAndReadNotice({
      settled: true,
      providerRefund: true,
      amountMinor: 48000,
    });
    expect(notice).toBe(
      "The payment provider had already refunded this order. It is marked refunded and has left the queue.",
    );
    // Both halves: no figure at all, and never the total.
    expect(notice).not.toContain("EGP");
    expect(notice).not.toContain("480.00");
    expect(notice).not.toContain("whose total is");
  });

  it("carries no figure on the provider arm when the total is zero", async () => {
    const notice = await settleAndReadNotice({
      settled: true,
      providerRefund: true,
      amountMinor: 0,
    });
    expect(notice).toBe(
      "The payment provider had already refunded this order. It is marked refunded and has left the queue.",
    );
    expect(notice).not.toContain("EGP");
    expect(notice).not.toContain("0.00");
  });

  it("says the amount was not reported rather than filling in a zero the route never sent", async () => {
    const notice = await settleAndReadNotice({ settled: true });
    expect(notice).toBe(
      "Marked refunded. The order has left the queue, and the amount recorded was not reported.",
    );
    expect(notice).not.toContain("0.00 EGP");
  });

  it("does not turn an unreadable figure into a payout of nothing", async () => {
    const notice = await settleAndReadNotice({ settled: true, amountMinor: "not a number" });
    expect(notice).toBe(
      "Marked refunded. The order has left the queue, and the amount recorded was not reported.",
    );
  });
});

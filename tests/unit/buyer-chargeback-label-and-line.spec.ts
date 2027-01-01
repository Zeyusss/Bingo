// The buyer is told the bank has ruled, and told the truth while it has not.
//
// The buyer's order list and order page print one label from the headline, and until this cut the
// label came from `refundStatus` while the sentence under it came from the money outcome. The
// payload proves the difference already - `refundSweepStopped` is `"chargebackLoss"` exactly when a
// loss was recorded (`refund-sweep.ts:50`, from the loss columns the buyer's select reads and does
// not send) - so a buyer whose bank had ruled was still told "Payment disputed", and the only line
// that said otherwise was the detail the list truncates.
//
// Two cases are the controls this cut turns on: the same row with and without the token, so the
// word is the difference the token makes rather than a label that changed everywhere; and a won
// dispute, which writes no token and no refund status, so the row must read exactly as it did
// before - the money stayed, and the page says nothing about a dispute.
//
// The seller's and the admin's words are not this module's: `refundLabelFor("disputed")` is still
// "Payment disputed", and the last case holds that so the buyer's word cannot leak into theirs.
import { orderHeadlineForScreen } from "../../packages/utils/order-headline";
import { readHeadlineForOrder } from "../../packages/utils/order-headline-for-order";
import {
  BUYER_CHARGEBACK_LOST_LABEL,
  BUYER_DISPUTED_OPEN_SENTENCE,
  CHARGEBACK_LOST_LINE,
  REFUND_DISPUTED_SENTENCE,
  refundLabelFor,
} from "../../packages/utils/refund-copy";

const state = (over: Record<string, unknown> = {}) => ({
  status: "Paid",
  deliveryStatus: "Delivered",
  headline: "delivered",
  moneyState: "paid",
  refundedMinor: 0,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: true,
  unknownKinds: [] as string[],
  ...over,
});

const row = (over: Record<string, unknown> = {}) => ({
  status: "Paid",
  refundStatus: "disputed",
  paymentMethod: "Credit Card",
  total: 80,
  refundedMinor: 0,
  refundSettledMinor: 0,
  ...over,
});

// The buyer reading, which is what the buyer's list and page ask for, and the staff reading, which
// is the default every other caller gets. Both are driven on the same row so the two cannot drift.
const headline = (over: Record<string, unknown> = {}, audience: "buyer" | "staff" = "buyer") =>
  orderHeadlineForScreen(state() as never, row(over) as never, {}, {}, audience);

describe("the buyer's word for a chargeback", () => {
  it("says the payment was reversed once a loss is recorded", () => {
    const view = headline({ refundSweepStopped: "chargebackLoss" });

    expect(view.label).toBe("Payment reversed");
    expect(view.label).toBe(BUYER_CHARGEBACK_LOST_LABEL);
    // The sentence was already right, and it is the completed one - not the open one.
    expect(view.refundDetail?.sentence).toBe(CHARGEBACK_LOST_LINE);
  });

  it("still says disputed when the token is absent, and claims nothing about the bank's decision", () => {
    // The control for the case above: the same row, same refund status, no loss token. The label
    // must not move, and the sentence must not assert that the bank is taking the money back - the
    // token proves a dispute touched this payment and nothing more, so "is taking this payment
    // back" was a claim the payload could not support.
    const view = headline({ refundSweepStopped: null });

    expect(view.label).toBe("Payment disputed");
    expect(view.label).not.toBe(BUYER_CHARGEBACK_LOST_LABEL);
    expect(view.refundDetail?.sentence).toBe(BUYER_DISPUTED_OPEN_SENTENCE);
    expect(view.refundDetail?.sentence).not.toContain("is taking this payment back");
  });

  it("reads the loss from the token even when the refund column has been cleared", () => {
    // `chargeback-order-writes.ts` writes "disputed" on open and again on loss, and null on a win -
    // so a loss row can arrive with no status at all. The token is the fact; the column is not.
    const view = headline({ refundStatus: null, refundSweepStopped: "chargebackLoss" });

    expect(view.label).toBe("Payment reversed");
    expect(view.refundDetail?.sentence).toBe(CHARGEBACK_LOST_LINE);
  });

  it("leaves a won dispute exactly as it was", () => {
    // A win writes `refundStatus: null` and records no loss, so the row carries neither signal.
    // Nothing about a dispute should appear: the money stayed with the shop, and the ordinary
    // headline is the truth.
    const view = headline({ refundStatus: null, refundSweepStopped: null });

    expect(view.label).not.toBe("Payment reversed");
    expect(view.label).not.toBe("Payment disputed");
    expect(view.sentence).toBe("It arrived.");
    expect(view.refundDetail).toBeUndefined();
  });

  it("carries the same two answers on the headline the buyer's list is served", () => {
    // The list does not build the label itself: it prints `order.orderHeadline`, which the service
    // answers from the row and its log (`readHeadlineForOrder`). Driven through that path so the
    // case covers what the table actually renders rather than the function behind it only.
    const folded = state() as never;
    const lost = readHeadlineForOrder(row({ chargebackLostAt: new Date("2026-12-05T10:00:00Z") }) as never, folded, null, false, undefined, "buyer");
    const open = readHeadlineForOrder(row() as never, folded, null, false, undefined, "buyer");

    expect(lost.label).toBe("Payment reversed");
    expect(open.label).toBe("Payment disputed");
  });

  it("gives the seller the word it had, on the row the buyer's word would change", () => {
    const staffLoss = headline({ refundSweepStopped: "chargebackLoss" }, "staff");
    const staffOpen = headline({ refundSweepStopped: null }, "staff");
    const sellerDashboard = readHeadlineForOrder(
      row({ chargebackLostAt: new Date("2026-12-05T10:00:00Z") }) as never,
      state() as never,
      null,
      false,
    );

    expect(staffLoss.label).toBe("Payment disputed");
    expect(staffOpen.label).toBe("Payment disputed");
    expect(staffOpen.refundDetail?.sentence).toBe(REFUND_DISPUTED_SENTENCE);
    // The staff sentence claims what the payload proves: a dispute is open. It used to say the bank
    // "is taking this payment back", which is a claim about the bank that a row carrying the disputed
    // token cannot support - it is written when the dispute opens and again when it is lost. The
    // sentence now says a refund cannot be issued while the chargeback is open, which is the fact the
    // door is shut on.
    expect(staffOpen.refundDetail?.sentence).toContain("while the bank's chargeback is open");
    expect(staffOpen.refundDetail?.sentence).not.toContain("is taking this payment back");
    expect(sellerDashboard.label).toBe("Payment disputed");
    expect(sellerDashboard.label).not.toBe(BUYER_CHARGEBACK_LOST_LABEL);
  });

  it("does not move the seller's or the admin's word", () => {
    // Their vocabulary is theirs: they read the loss from the columns they are given, and this cut
    // is the buyer's copy. The word the other audiences print is unchanged, which is the guard
    // against the buyer's label leaking into a shared reader.
    expect(refundLabelFor("disputed")).toBe("Payment disputed");
    expect(refundLabelFor("disputed")).not.toBe(BUYER_CHARGEBACK_LOST_LABEL);
  });
});

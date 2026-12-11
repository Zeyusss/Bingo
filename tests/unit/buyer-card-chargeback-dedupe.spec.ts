// The chargeback card must not tell one fact twice, and the deletion must not reach a line
// the sentence does not replace.
//
// The suppression is gated on two halves: the sentence came from one of the two chargeback
// arms of the `placed` headline, and the line is one of the two chargeback constants by
// identity. These cases pin the second half from both sides - the lines that must survive a
// chargeback sentence, and the two that must not - because the rest of the suite never passes
// a moneyOutcome to orderStatusView, so a suppression keyed on the wrong input (moneyState,
// or a substring of the copy) stays green there. V16 is the clearest example: it pins the
// partial-refund pair and calls orderStatusView with no moneyOutcome at all.
import {
  deriveOrderState,
  orderStatusView,
  type DerivedOrderState,
  type StoredOrderEvent,
} from "@packages/utils/order-state";
import { CHARGEBACK_LOST_LINE, refundLineFor } from "@packages/utils/refund-copy";
import type { MoneyOutcome } from "@packages/utils/money-outcome";

const AT = new Date("2026-12-01T10:00:00.000Z");

const ev = (
  seq: number,
  kind: string,
  extra: Partial<StoredOrderEvent> = {}
): StoredOrderEvent => ({ seq, kind, actorType: "system", at: AT, data: null, ...extra });

const fold = (events: StoredOrderEvent[]): DerivedOrderState => {
  const state = deriveOrderState(events);
  if (!state) throw new Error("the log folded to nothing; this row expects a state");
  return state;
};

const PAID = [ev(1, "order_placed"), ev(2, "payment_settled")];

const TAKEN_BACK: MoneyOutcome = { kind: "taken_back_by_bank" };
const DISPUTE_OPEN: MoneyOutcome = { kind: "disputed_open" };

const LOST_SENTENCE =
  "Your bank has taken this payment back through a chargeback, so the shop does not have your money.";
const OPEN_SENTENCE =
  "Your bank is taking this payment back through a chargeback, so nothing is settled on this order until the bank decides.";

describe("a chargeback sentence does not swallow a line it does not replace", () => {
  it("C1 a partial refund under a lost chargeback keeps both figures", () => {
    // The shape that loses money copy if the suppression is keyed on moneyState: here
    // moneyState is "partly_refunded" while the money outcome is the clawback, so an
    // arm-wide or moneyState-keyed skip deletes a figure the sentence never states.
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "refund_committed"),
        ev(4, "refund_settled", { data: { amountMinor: 15000, full: false } }),
      ]),
      { totalMajor: 500, moneyOutcome: TAKEN_BACK, refundSweepStopped: "chargebackLoss" }
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(LOST_SENTENCE);
    expect(view.lines).toEqual([
      "150.00 EGP of 500.00 EGP has been refunded.",
      "It can take 5 to 10 business days to appear in your bank or wallet, depending on your provider.",
    ]);
  });

  it("C2 a pending refund stopped by a lost chargeback prints no line, because its own line is the lost one", () => {
    // moneyState "refund_pending" reaches CHARGEBACK_LOST_LINE from its own arm when the
    // sweep's stop token names the loss. The sentence on this row names the chargeback, so
    // the line is the second telling and goes. A moneyState-keyed suppression misses this
    // one entirely and leaves the duplication on screen.
    const view = orderStatusView(fold([...PAID, ev(3, "refund_committed")]), {
      totalMajor: 500,
      moneyOutcome: TAKEN_BACK,
      refundSweepStopped: "chargebackLoss",
    });
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(LOST_SENTENCE);
    expect(view.lines).toEqual([]);
  });

  it("C3 a pending refund with no stop token keeps the sentence that says we are still watching", () => {
    // Same moneyState, no stop token: the line is the pending one, not the chargeback
    // line, so nothing is suppressed. The clawback here comes from the loss columns, which
    // is a seller or admin payload - the buyer's response sends the stop token instead.
    const view = orderStatusView(fold([...PAID, ev(3, "refund_committed")]), {
      totalMajor: 500,
      moneyOutcome: TAKEN_BACK,
    });
    expect(view.sentence).toBe(LOST_SENTENCE);
    expect(view.lines).toEqual([
      "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    ]);
  });

  it("C4 an unverified refund keeps the line that says the provider could not be read", () => {
    const view = orderStatusView(
      fold([...PAID, ev(3, "refund_committed"), ev(4, "refund_unverified")]),
      { totalMajor: 500, moneyOutcome: DISPUTE_OPEN }
    );
    expect(view.sentence).toBe(OPEN_SENTENCE);
    expect(view.lines).toEqual([
      "We could not reach your payment provider to check this refund. We will try again, and this page will show the answer once we have it.",
    ]);
  });
});

describe("the deletion itself", () => {
  it("C5 a placed order with an open dispute prints the sentence and no chargeback line", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "chargeback_opened")]), {
      totalMajor: 500,
      moneyOutcome: DISPUTE_OPEN,
    });
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(OPEN_SENTENCE);
    expect(view.lines).toEqual([]);
    expect(view.lines).not.toContain(refundLineFor("disputed"));
    expect(view.lines).not.toContain(CHARGEBACK_LOST_LINE);
  });

  it("C6 a placed order with a lost chargeback prints the sentence and no chargeback line", () => {
    const view = orderStatusView(
      fold([...PAID, ev(3, "chargeback_opened"), ev(4, "chargeback_lost")]),
      { totalMajor: 500, moneyOutcome: TAKEN_BACK, refundSweepStopped: "chargebackLoss" }
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(LOST_SENTENCE);
    expect(view.lines).not.toContain(CHARGEBACK_LOST_LINE);
    expect(view.lines).not.toContain(refundLineFor("disputed"));
  });

  it("C7 a delivered order under an open dispute keeps the line, because its sentence says where the parcel is", () => {
    // The structural proof that the deletion cannot reach another headline: the two
    // chargeback sentences live inside case "placed", a delivered row's sentence is
    // "It arrived.", and the in-flight line is then the only line naming the chargeback.
    const view = orderStatusView(
      fold([...PAID, ev(3, "delivered"), ev(4, "chargeback_opened")]),
      { totalMajor: 500, moneyOutcome: DISPUTE_OPEN }
    );
    expect(view.label).toBe("Delivered");
    expect(view.sentence).toBe("It arrived.");
    expect(view.lines).toEqual([
      "There is no refund from us to wait for while your bank is taking this payment back through a chargeback.",
    ]);
  });
});

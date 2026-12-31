import { refundedSettledSentence } from "../../packages/utils/refund-copy";
// The words a buyer reads for an order's state, pinned whole.
//
// The fold spec proves a sequence of events produces a headline. This one proves
// the sentence under it, which is the part a person actually reads. Every
// expectation here is a whole string, never a fragment and never a "does not
// contain": a partial assertion goes green on a version that says the same thing
// wrongly, and a negative one goes green on silence.
//
// The secondary lines are asserted as an ordered array, because the order is the
// design: the money under a cancelled order, the step under a problem, the
// delivery fact a refund demoted.
import {
  ARRIVED_BEFORE_ORDER_ENDED_LINE,
  DELIVERY_STEP_SENTENCE,
  MONEY_FACT_STATE_LIST,
  REFUNDED_BEFORE_DELIVERY_LINE,
  REFUND_STATE_SENTENCE,
  STATE_MAY_BE_BEHIND_LINE,
  deriveOrderState,
  orderStatusView,
  type DerivedOrderState,
  type StoredOrderEvent,
} from "@packages/utils/order-state";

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

// A hand payout is money a person sends, not money a provider completes. The partly-refunded arm used
// to guard the waiting-time line on a cash order alone, so a row whose refund the queue had taken over
// - `refundStatus === "manual_pending"`, which the page passes as `refundHandPaid` - still printed a
// bank window under the amount, two lines above a money block saying the rest is paid back by hand.
// The window is right for a card refund that is genuinely in flight, so both arms are pinned here: the
// absence on a hand payout, and the presence on a card.
describe("the waiting-time line on a partly refunded order", () => {
  const PARTLY = [
    ev(1, "order_placed"),
    ev(2, "payment_settled"),
    ev(3, "refund_committed"),
    ev(4, "refund_settled", { data: { amountMinor: 3000, full: false } }),
  ];
  const PARTIAL = "30.00 EGP of 80.00 EGP has been refunded.";
  const WINDOW =
    "It can take 5 to 10 business days to appear in your bank or wallet, depending on your provider.";

  it("says nothing about a bank or a provider when the refund was handed to a person", () => {
    const view = orderStatusView(fold(PARTLY), { totalMajor: 80, refundHandPaid: true });
    // The amount stays: the money did come back, and the buyer's record of it is this line.
    expect(view.lines).toEqual([PARTIAL]);
  });

  it("keeps the window for a card refund that is still in flight", () => {
    // The other arm, so the case above cannot be satisfied by dropping the window everywhere.
    const view = orderStatusView(fold(PARTLY), { totalMajor: 80, refundHandPaid: false });
    expect(view.lines).toEqual([PARTIAL, WINDOW]);
  });

  it("keeps the window when the refund is on a card and the page says nothing about a hand payout", () => {
    // `refundHandPaid` absent is the ordinary card row: the flag is the caller's reading of a column
    // that is only set when the queue took the refund over, so absent must read as "not a hand payout".
    const view = orderStatusView(fold(PARTLY), { totalMajor: 80 });
    expect(view.lines).toEqual([PARTIAL, WINDOW]);
  });
});

describe("the sentence under the status line", () => {
  it("V1 awaiting_payment", () => {
    const view = orderStatusView(fold([ev(1, "order_placed")]));
    expect(view.label).toBe("Waiting for payment");
    expect(view.sentence).toBe(
      "We will start on this order when the payment goes through."
    );
    expect(view.lines).toEqual([]);
  });

  it("V2 placed on a paid card order", () => {
    const view = orderStatusView(fold(PAID));
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe("The shop has your payment and is getting the order ready.");
    expect(view.lines).toEqual([]);
  });

  it("V3 placed on a cash order does not reuse the card wording", () => {
    const view = orderStatusView(fold([ev(1, "cod_placed")]), { cashOnDelivery: true });
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe("You pay when it arrives.");
    expect(view.lines).toEqual([]);
  });

  it("V3b a cash order whose problem was answered says so, not the payment line", () => {
    // cod_placed, a problem, and the decision that answered it. The problem sentence
    // has to win: the buyer already knows how they are paying, and the thing they are
    // waiting on is an answer about the problem. Before the reorder this case rendered
    // "You pay when it arrives." - the payment instruction repeated over the answer.
    const view = orderStatusView(
      fold([
        ev(1, "cod_placed"),
        ev(2, "problem_reported"),
        ev(3, "dispute_resolved", { data: { outcome: "delivered" } }),
      ]),
      { cashOnDelivery: true }
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(
      "The problem you reported was looked at, and the order is moving again."
    );
  });

  it("V3c a cash order the log says is paid does not tell the buyer to pay on arrival", () => {
    // The row the reorder exists for. The caller's flag says cash, the log says the
    // money settled - and a sentence stating a money fact has to be true because of
    // the log. Before the reorder this rendered "You pay when it arrives." on an
    // order the fold says was paid.
    const view = orderStatusView(
      fold([ev(1, "cod_placed"), ev(2, "payment_settled")]),
      { cashOnDelivery: true }
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(
      "The shop has your payment and is getting the order ready."
    );
  });

  it("V3d a placed order the fold says is unpaid does not claim the shop has the money", () => {
    // The row the arm's comment is about: the fold says cod_placed and unpaid, and the
    // caller's flag says not cash. A flag may narrow the choice, never widen it, so the
    // paid sentence cannot be selected here. It used to be, and this case is what makes
    // the comment above the arm true of the code.
    // The payment block makes the fold answer this itself: `cod_placed` is the event
    // that makes an order a cash order, so the caller's flag cannot talk the arm out of
    // the cash sentence - the log wins, and a false flag on a cash order no longer
    // reaches the paid sentence.
    const view = orderStatusView(fold([ev(1, "cod_placed")]), { cashOnDelivery: false });
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe("You pay when it arrives.");
  });

  it("V3e a partly refunded order says what came back, not that the shop is preparing it", () => {
    // Money went in and part of it came back. The arm above used to select the paid
    // sentence on `moneyState === "paid"` alone, so this order fell to the unpaid
    // sentence: "We will start on this order when the payment goes through." over a
    // payment that had already gone through. The figures the payment block prints
    // underneath would have sat under a sentence contradicting them.
    const view = orderStatusView(
      fold([
        ev(1, "order_placed"),
        ev(2, "payment_settled"),
        ev(3, "refund_settled", { data: { amountMinor: 15000, full: false } }),
      ])
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe("Part of this order's payment has been refunded.");
  });

  it("V3f a refund in flight says the refund, not that the shop is getting the order ready", () => {
    // Row 2266: this case used to pin the paid sentence as "the answer this cut gives,
    // not as the right words". The words are here now - a buyer whose refund is being
    // arranged is no longer told the shop is getting their order ready. `disputed`
    // never reaches this arm: the moneyOutcome arms answer it first.
    const view = orderStatusView(
      fold([
        ev(1, "order_placed"),
        ev(2, "payment_settled"),
        ev(3, "refund_committed"),
      ])
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(
      "Your refund is being arranged, so the shop is not getting this order ready."
    );
  });

  it("V3g a refund our team holds says the money is not back, and never that it was paid", () => {
    // `refund_manual` is set from `refund_failed` and nothing else, so the sentence this cut
    // replaces - "Your refund was paid to you by our team" - told a buyer their money had
    // arrived on a provider refund that had failed. The second assertion is the one that
    // matters: it holds the vocabulary rather than the wording, so a rewrite that keeps the
    // meaning passes and a rewrite that restores the claim fails.
    const view = orderStatusView(
      fold([
        ev(1, "order_placed"),
        ev(2, "payment_settled"),
        ev(3, "refund_committed"),
        ev(4, "refund_failed"),
      ])
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toContain("not back yet");
    expect(view.sentence).not.toContain("paid to you");
  });

  it("V3h every money fact state has a sentence except the one that is answered earlier", () => {
    // Row 3375. The map is an `Omit` of `disputed`, so a state added to `MONEY_FACT_STATE_LIST`
    // is a compile error here rather than a state that quietly takes the paid sentence - which is
    // what the `Partial` this replaces promised and did not give. This case is the runtime half:
    // it fails if the type is widened back, and it names the omission so the next state added has
    // to decide rather than inherit.
    const missing = MONEY_FACT_STATE_LIST.filter(
      (state) => state !== "disputed" && typeof REFUND_STATE_SENTENCE[state as never] !== "string",
    );
    expect(missing).toEqual([]);
    expect(Object.keys(REFUND_STATE_SENTENCE).sort()).toEqual(
      MONEY_FACT_STATE_LIST.filter((state) => state !== "disputed").sort(),
    );
  });

  it("V3i a refund nobody could read does not say one was sent", () => {
    // Row 3377. `refund_unverified` means the provider could not be read, not that a refund failed
    // and not that one was sent; "was sent" was an outcome claim about money nobody had checked.
    const view = orderStatusView(
      fold([
        ev(1, "order_placed"),
        ev(2, "payment_settled"),
        ev(3, "refund_committed"),
        ev(4, "refund_unverified"),
      ])
    );
    // Whole string, per this file's rule: a fragment assertion goes green on a version that says
    // the same thing wrongly, and a negative one goes green on silence. The sentence must claim no
    // outcome - not that a refund failed, and not that one was sent.
    expect(view.sentence).toBe(
      "We could not confirm whether this order's refund went back, so the shop is not getting it ready.",
    );
  });

  it("V4 placed after a problem was closed without cancelling says so", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "problem_reported"),
        ev(4, "dispute_resolved", { data: { outcome: "rejected" } }),
      ])
    );
    expect(view.label).toBe("Order placed");
    expect(view.sentence).toBe(
      "The problem you reported was looked at, and the order is moving again."
    );
    expect(view.lines).toEqual([]);
  });

  it("V5 packed", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "packed")]));
    expect(view.label).toBe("Packed");
    expect(view.sentence).toBe("It is packed and waiting for the courier.");
    expect(view.lines).toEqual([]);
  });

  it("V6 shipped", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "shipped")]));
    expect(view.label).toBe("Shipped");
    expect(view.sentence).toBe("It has left the shop.");
    expect(view.lines).toEqual([]);
  });

  it("V7 out for delivery", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "out_for_delivery")]));
    expect(view.label).toBe("Out for delivery");
    expect(view.sentence).toBe("The courier has it and is on the way to you.");
    expect(view.lines).toEqual([]);
  });

  it("V8 delivered", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "delivered")]));
    expect(view.label).toBe("Delivered");
    expect(view.sentence).toBe("It arrived.");
    expect(view.lines).toEqual([]);
  });

  it("V9 problem with no case, and the parcel's position is the second line", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "shipped"), ev(4, "problem_reported")]));
    expect(view.label).toBe("Problem reported");
    expect(view.sentence).toBe(
      "You reported a problem with this order. We are looking at it."
    );
    expect(view.lines).toEqual(["It has left the shop."]);
  });

  it("V10 problem with a case open points at the page the answer comes on", () => {
    const view = orderStatusView(
      fold([...PAID, ev(3, "shipped"), ev(4, "problem_reported"), ev(5, "case_opened")])
    );
    expect(view.label).toBe("Problem reported");
    expect(view.sentence).toBe(
      "You reported a problem and a case is open on it. We will answer you on this page."
    );
    expect(view.lines).toEqual(["It has left the shop."]);
  });

  it("V11 a refunded order leads with the money, and the card sentence is the status line", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "delivered"),
        ev(4, "refund_committed"),
        ev(5, "refund_settled", { data: { amountMinor: 500000, full: true } }),
      ]),
      { refundMethod: "card" }
    );
    expect(view.label).toBe("Refunded");
    // The sentence itself is owned by packages/utils/refund-copy.ts and read here rather than
    // retyped, so this case pins that the status line IS the card sentence, not a copy of its
    // words from a particular day.
    expect(view.sentence).toBe(refundedSettledSentence());
    // Delivered, so there is no demoted delivery line - but the arrival is a fact the status
    // block must not drop when the order ends. The parcel came, and this is the only place
    // that says so once the money owns the headline.
    expect(view.lines).toEqual([ARRIVED_BEFORE_ORDER_ENDED_LINE]);
  });

  it("V11c a delivered order cancelled by the event still says the parcel arrived", () => {
    // The shared cancel helper writes deliveryStatus "Cancelled" in the same update it
    // writes the status, so the column cannot carry the arrival. The fold records it as
    // its own fact and this line is what tells the buyer their parcel came.
    const view = orderStatusView(
      fold([...PAID, ev(3, "delivered"), ev(4, "cancelled")])
    );
    expect(view.label).toBe("Cancelled");
    expect(view.sentence).toBe("This order was cancelled.");
    expect(view.lines).toEqual([ARRIVED_BEFORE_ORDER_ENDED_LINE]);
  });

  it("V11d a cancelled order that never arrived says nothing about a parcel", () => {
    // The other half of V11c, and the reason it is a pair: without this one the arrival
    // condition could be `true` and every cancelled order would claim a delivery.
    const view = orderStatusView(fold([...PAID, ev(3, "shipped"), ev(4, "cancelled")]));
    expect(view.label).toBe("Cancelled");
    expect(view.lines).toEqual([]);
  });

  it("V11e a cancelled order whose status column a later settlement overwrote still reads cancelled", () => {
    // `payment_settled` writes status "Paid" and touches nothing else, so a provider webhook
    // that settles after the buyer cancelled overwrites the word the column carried while the
    // log still ends in a cancellation. The words come from the fold's headline, which is
    // decided from the fold's axis: a reader that re-derived the axis from the columns would
    // call this order placed and tell the buyer it is on its way.
    const view = orderStatusView(
      fold([...PAID, ev(3, "shipped"), ev(4, "cancelled"), ev(5, "payment_settled")])
    );
    expect(view.label).toBe("Cancelled");
    expect(view.sentence).toBe("This order was cancelled.");
    expect(view.lines).toEqual([]);
  });

  it("V11g an older payload on the shape the slice exists for still says cancelled and arrived", () => {
    // V11f proves the fallback on the easy shape: its status column already reads "Cancelled",
    // so re-deriving from the columns alone is enough there. This is the shape the field exists
    // for - the status column overwritten to "Paid" by a later settlement, the ending still in
    // the log, and the parcel delivered before it - sent by a service that predates `axis`.
    // Narrowing the fallback to the two columns answers "confirmed" here and silently drops the
    // arrival line, which is why the fallback has to hand the whole state to `orderAxisOf`:
    // `wasCancelled` is the only field that answers.
    const { axis, ...withoutAxis } = fold([
      ...PAID,
      ev(3, "delivered"),
      ev(4, "cancelled"),
      ev(5, "payment_settled"),
    ]);
    expect(axis).toBe("cancelled");
    expect(withoutAxis.status).toBe("Paid");
    expect(withoutAxis.wasCancelled).toBe(true);
    const view = orderStatusView(withoutAxis as unknown as DerivedOrderState);
    expect(view.label).toBe("Cancelled");
    expect(view.lines).toEqual([ARRIVED_BEFORE_ORDER_ENDED_LINE]);
  });

  it("V11f a state from a service older than the field still says the parcel arrived", () => {
    // `order.state` arrives as JSON and nothing validates it, so during a rolling deploy the
    // page can be handed a state folded by a service that did not carry `axis`. The reader
    // falls back to the columns for that payload, which is the answer it gave before the field
    // existed. Written as a literal, and cast through `unknown`, because that is exactly what
    // the payload is: a state no build in this tree would fold, and one the type cannot express
    // without the field the reader is guarding against.
    const older = {
      status: "Cancelled",
      deliveryStatus: "Cancelled",
      moneyState: "paid",
      headline: "cancelled",
      paymentTerms: "prepaid",
      problemOpen: false,
      problemResolved: false,
      caseOpen: false,
      refundedMinor: 0,
      unknownKinds: [],
      wasDelivered: true,
      wasCancelled: true,
    } as unknown as DerivedOrderState;
    const view = orderStatusView(older);
    expect(view.label).toBe("Cancelled");
    expect(view.lines).toEqual([ARRIVED_BEFORE_ORDER_ENDED_LINE]);
  });

  it("V11b a refund before delivery keeps the fact that it was never delivered", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "refund_committed"),
        ev(4, "refund_settled", { data: { amountMinor: 500000, full: true } }),
      ]),
      { refundMethod: "cash" }
    );
    expect(view.label).toBe("Refunded");
    expect(view.sentence).toBe(
      "It has been paid back by our team rather than through your payment method."
    );
    expect(view.lines).toEqual([REFUNDED_BEFORE_DELIVERY_LINE]);
    expect(REFUNDED_BEFORE_DELIVERY_LINE).toBe(
      "This order was refunded before it was delivered."
    );
  });

  // The row the live verifier photographed: the column says Delivered, the log carries a placed
  // event and no delivered event, so the fold's step is "Ordered" - a positive answer that is
  // wrong about a parcel already in the buyer's hands.
  //
  // This pair with V11b is the whole proof, and neither half works alone: V11b is the same fold
  // with no column and the sentence prints, so this case reds if the veto is deleted; this case
  // is a refunded order that WAS delivered, so it reds if the veto is widened to every refunded
  // row. The assertion here is the absence.
  it("V11h a delivered column stops the before-delivery sentence the fold would print", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "refund_committed"),
        ev(4, "refund_settled", { data: { amountMinor: 500000, full: true } }),
      ]),
      { refundMethod: "cash", deliveryStatusColumn: "Delivered" }
    );
    expect(view.label).toBe("Refunded");
    expect(view.lines).not.toContain(REFUNDED_BEFORE_DELIVERY_LINE);
  });

  // The third clause of that condition, and the one nothing held: a fold that carries no delivery
  // step at all is the fold having no answer, not an answer of "not delivered". Printing the line
  // over it turns "nothing says it arrived" into "it never arrived", which is the same mistake the
  // column veto stops, one layer in - and it is the shape a payload from a service older than the
  // field has.
  it("V11i a fold with no delivery step at all says nothing about the parcel", () => {
    const settled = fold([
      ...PAID,
      ev(3, "refund_committed"),
      ev(4, "refund_settled", { data: { amountMinor: 500000, full: true } }),
    ]);
    const older = { ...settled, deliveryStatus: undefined } as unknown as DerivedOrderState;
    const view = orderStatusView(older, { refundMethod: "cash" });
    expect(view.label).toBe("Refunded");
    expect(view.lines).not.toContain(REFUNDED_BEFORE_DELIVERY_LINE);
  });

  // Row 2222. The buyer read one sentence for every cancellation that was not their own, so a
  // shop an operator closed and an order a newer checkout replaced said the same thing. Each
  // cause gets its own whole sentence, and the shape with no cause keeps the plain one.
  it("V12a a cancellation caused by an operator closing the shop promises the money only when it went back", () => {
    // The write carries `refunded` on the same event and it is false when the refund failed, so
    // the sentence has three shapes. The version that promised the money unconditionally told a
    // buyer their refund was coming on a row where it had failed.
    const cancelled = fold([...PAID, ev(3, "order_closed", { actorType: "provider" })]);
    const sentenceFor = (cancelledRefunded: boolean | null) =>
      orderStatusView(cancelled, {
        cancelledBy: "provider",
        cancelledCause: "shop_blocked",
        cancelledRefunded,
      }).sentence;

    expect(sentenceFor(true)).toBe(
      "The shop is no longer available, so this order was cancelled. Your money is on its way back.",
    );
    expect(sentenceFor(false)).toBe(
      "The shop is no longer available, so this order was cancelled. Your refund is with us and has not gone through yet.",
    );
    // No money fact on the event: the sentence says the cancellation and stops.
    expect(sentenceFor(null)).toBe("The shop is no longer available, so this order was cancelled.");
  });

  it("V12b a cancellation caused by a newer checkout says so", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "order_closed", { actorType: "provider" })]), {
      cancelledBy: "provider",
      cancelledCause: "session_replaced",
    });
    expect(view.sentence).toBe("A newer checkout replaced this order, so it was cancelled.");
  });

  it("V12c a cancellation caused by a payment that never completed says nothing was charged", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "order_closed", { actorType: "provider" })]), {
      cancelledBy: "provider",
      cancelledCause: "intent_cancelled",
    });
    expect(view.sentence).toBe(
      "The payment didn't go through, so this order was cancelled. Nothing was charged.",
    );
  });

  it("V12d a cancellation with no cause on the record keeps the plain sentence", () => {
    const view = orderStatusView(fold([...PAID, ev(3, "order_closed", { actorType: "provider" })]), {
      cancelledBy: "provider",
      cancelledCause: null,
    });
    expect(view.sentence).toBe("This order was cancelled.");
  });

  it("V12 cancelled by the buyer addresses the buyer", () => {
    const view = orderStatusView(
      fold([...PAID, ev(3, "cancelled", { actorType: "buyer" })]),
      { cancelledBy: "buyer" }
    );
    expect(view.label).toBe("Cancelled");
    expect(view.sentence).toBe("You cancelled this order.");
    expect(view.lines).toEqual([]);
  });

  it("V11c a refunded order that was never delivered says so, and does not say it arrived", () => {
    // The other side of the pair, asserted both ways: the arrival line is for a parcel that
    // came, and the before-delivery line is for one that did not. Neither order prints both.
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "refund_committed"),
        ev(4, "refund_settled", { data: { amountMinor: 500000, full: true } }),
      ]),
      { refundMethod: "card" }
    );
    expect(view.label).toBe("Refunded");
    expect(view.lines).toEqual([REFUNDED_BEFORE_DELIVERY_LINE]);
    expect(view.lines).not.toContain(ARRIVED_BEFORE_ORDER_ENDED_LINE);
  });

  it("V13c a cancelled order whose parcel arrived says it arrived", () => {
    // The platform closers leave deliveryStatus where it was, so a delivered order can end as
    // Cancelled. The parcel still came, and the status block is the only place that can say so.
    const view = orderStatusView(
      fold([...PAID, ev(3, "delivered"), ev(4, "order_closed")]),
      { cancelledBy: null }
    );
    expect(view.label).toBe("Cancelled");
    expect(view.lines).toEqual([ARRIVED_BEFORE_ORDER_ENDED_LINE]);
    expect(view.lines).not.toContain(REFUNDED_BEFORE_DELIVERY_LINE);
  });

  it("V13 cancelled by anyone else stays impersonal", () => {
    const view = orderStatusView(
      fold([...PAID, ev(3, "order_closed")]),
      { cancelledBy: null }
    );
    expect(view.label).toBe("Cancelled");
    expect(view.sentence).toBe("This order was cancelled.");
    // The platform closers leave the step where it was; a cancelled order does not
    // show it, so nothing here may render "Ordered".
    expect(view.lines).toEqual([]);
  });

  it("V13b cancelled with a refund in flight puts the money under it", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "packed"),
        ev(4, "cancelled", { actorType: "admin" }),
        ev(5, "refund_committed"),
      ]),
      { cancelledBy: "admin" }
    );
    expect(view.label).toBe("Cancelled");
    expect(view.sentence).toBe("This order was cancelled.");
    expect(view.lines).toEqual([
      "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    ]);
  });

  it("V14 closed without payment says nothing was charged", () => {
    const view = orderStatusView(fold([ev(1, "order_placed"), ev(2, "payment_abandoned")]));
    expect(view.label).toBe("Closed without payment");
    expect(view.sentence).toBe("This order closed without payment. Nothing was charged.");
    expect(view.lines).toEqual([]);
  });

  it("V15 a dispute under a delivered order is a line, not the status", () => {
    const view = orderStatusView(
      fold([...PAID, ev(3, "delivered"), ev(4, "chargeback_opened")])
    );
    expect(view.label).toBe("Delivered");
    expect(view.sentence).toBe("It arrived.");
    // An open dispute, not a loss: the log has chargeback_opened and nothing has answered it,
    // so the line is the in-progress one. A literal, because this file's own rule is that
    // every expectation is a whole string - reading it through the copy module would go green
    // on a tense change, which is exactly what this sentence has to catch.
    expect(view.lines).toEqual([
      "There is no refund from us to wait for while your bank is taking this payment back through a chargeback.",
    ]);
  });

  it("V15z-b a settlement that stated a zero on a row with NOTHING refunded yet leaves no refund sentence", () => {
    // Row 4309, and the third shape of V15z split out rather than left beside the two that carry no
    // figure. A settlement of zero on a priceable total leaves `refundedMinor` at 0, and the sentence
    // V15z prints for a settlement with no figure - "Part of the 500.00 EGP you paid has been refunded" -
    // would tell this buyer part of their money came back when the log says none did. The fold now
    // answers `paid`, and the view prints no refund line at all.
    //
    // THIS CASE RUNS ON A BARE ROW AND ONLY ON A BARE ROW: `refundedMinor` is 0 before the settlement.
    // A stated zero on a row that already holds a refunded figure is a different shape and is not
    // covered here - the figure does not move, the total refunded is unchanged, and the buyer keeps
    // their sentence (measured: 500 before, 500 after, `partly_refunded`, sentence unchanged). The
    // branch is keyed on the RESULTING FIGURE being zero, not on the arm being priced: what it cannot
    // reach is a row that already holds a refunded figure, because the figure it reads is the one the
    // row carries and not the order's total. An order WITH a total is reachable - B5d is that shape,
    // and it answers `paid` there - so "priced" is the wrong word for the boundary and this comment
    // said it.
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(4, "delivered"),
        ev(5, "refund_settled", { data: { amountMinor: 0, full: false } }),
      ]),
      { totalMajor: 500 },
    );
    expect(view.lines).toEqual([]);
  });

  it("V15z a settled partial with no amount says part came back, not zero", () => {
    // Three shapes reach this arm with no figure in either record, and all three are real:
    // `refund_settled` with `data: null` is every refund event the log already holds, the
    // same event with `{ full: false }` and no amount, and a recorded `amountMinor: 0`. The
    // fold carries nothing on all three, so the pair would print "0.00 EGP of 500.00 EGP has
    // been refunded", a figure the provider never reported. The guard is why this case exists: without it the sentence
    // is reachable. The arm returns the sentence alone - no note, because the window on a
    // row months old invites a buyer to wait - and that is what this asserts.
    // The two shapes that carry NO figure. A stated zero is the third shape this case used to hold and
    // it is now its own case below: row 4309 showed that a settlement which stated zero on a priceable
    // total leaves a refunded figure of zero, and the sentence here says part of the money came back.
    const shapes = [
      ev(3, "refund_settled", { data: null }),
      ev(3, "refund_settled", { data: { full: false } }),
    ];
    for (const settled of shapes) {
      const view = orderStatusView(fold([...PAID, ev(4, "delivered"), settled]), {
        totalMajor: 500,
      });
      expect(view.lines).toEqual([
        "Part of the 500.00 EGP you paid has been refunded.",
      ]);
    }
  });

  it("V16 a partial refund carries both numbers", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "delivered"),
        ev(4, "refund_committed"),
        ev(5, "refund_settled", { data: { amountMinor: 15000, full: false } }),
      ]),
      // Major units, which is what `orders.total` stores and what the page passes.
      // A refund of 15000 piastres on a 500 EGP order is 150.00 of 500.00: handed
      // straight to the comparison as piastres it reads 15000 >= 500 and the buyer is
      // told the whole payment came back.
      { totalMajor: 500 }
    );
    expect(view.label).toBe("Delivered");
    // #1328's pair, not a second sentence: the refunded figure and the total, then
    // when the money shows up.
    expect(view.lines).toEqual([
      "150.00 EGP of 500.00 EGP has been refunded.",
      "It can take 5 to 10 business days to appear in your bank or wallet, depending on your provider.",
    ]);
  });

  it("V17 a failed refund is owed, and the status does not move", () => {
    const view = orderStatusView(
      fold([...PAID, ev(3, "shipped"), ev(4, "refund_committed"), ev(5, "refund_failed")])
    );
    expect(view.label).toBe("Shipped");
    expect(view.lines).toEqual([
      "The money is still owed to you. Our team pays these back by hand rather than through your payment method.",
    ]);
  });

  it("V18 an unreadable kind puts the caveat above every other line", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "cancelled", { actorType: "buyer" }),
        ev(4, "refund_committed"),
        ev(5, "some_future_kind"),
      ]),
      { cancelledBy: "buyer" }
    );
    expect(view.label).toBe("Cancelled");
    expect(view.lines[0]).toBe(STATE_MAY_BE_BEHIND_LINE);
    expect(STATE_MAY_BE_BEHIND_LINE).toBe(
      "Part of this order's history was recorded by a newer version of the site, so this status may be behind."
    );
    // The money line is still there, below the caveat.
    expect(view.lines).toHaveLength(2);
  });

  it("V19 the lines keep their order: money, then the step under a problem", () => {
    const view = orderStatusView(
      fold([
        ...PAID,
        ev(3, "shipped"),
        ev(4, "problem_reported"),
        ev(5, "refund_committed"),
      ])
    );
    expect(view.label).toBe("Problem reported");
    expect(view.lines).toEqual([
      "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
      "It has left the shop.",
    ]);
  });

  it("V20 every delivery step sentence is pinned whole", () => {
    expect(DELIVERY_STEP_SENTENCE).toEqual({
      Ordered: "The shop is getting it ready.",
      Packed: "It is packed and waiting for the courier.",
      Shipped: "It has left the shop.",
      "Out for Delivery": "The courier has it and is on the way to you.",
      Delivered: "It arrived.",
    });
  });
});

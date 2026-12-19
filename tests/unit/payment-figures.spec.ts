// The figures under the payment block's sentence.
//
// The block printed `orders.total` under a label chosen from the column's
// `status === "Paid"`. On a partly refunded order that put "Total Paid 5,000.00 EGP"
// under "150.00 EGP of 5,000.00 EGP has been refunded" - the buyer doing the
// subtraction the page should have done. These cases pin the three figures, the
// conversion between the column's major units and the log's minor ones, and the
// figures that must not print when the number behind them is missing.
import {
  CASE_STATES_WITH_SHOP,
  cashOwedLineFor,
  paymentFiguresOf,
  paymentLineOf,
} from "@packages/utils/payment-copy";

const figures = (rows: { label: string; value: string }[]) =>
  rows.map((row) => `${row.label}: ${row.value}`);

describe("the payment block's figures", () => {
  it("prints the cost, what came back and what is left on a partly refunded order", () => {
    // 15000 is the log's minor unit (piastres); 5000 is `orders.total` in major.
    // A reader that hands the stored total to something expecting minor reads this
    // as a full refund of a 50.00 order.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "partly_refunded", refundedMinor: 15000 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual([
      "Order total: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Remaining: 4,850.00 EGP",
    ]);
  });

  it("prints the settled figure beside Not yet back on a pending refund", () => {
    // The same row as the case above, one state over: a fold that settled 150.00 and then
    // committed the rest reads `refund_pending`, and the decision that keeps that label rests on
    // the settled figure still printing beside it - "Refunded 150.00" and "Not yet back 4,850.00"
    // are two facts about the same order and the reader needs both. The label comes from the
    // map keyed by money state, so this key is one line away from the manual key pinned in the
    // chargeback describe, and it had no case of its own until now.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_pending", refundedMinor: 15000 },
          totalMajor: 5000,
          moneyArrived: true,
          moneyOutcome: { kind: "owed" },
        })
      )
    ).toEqual([
      "Order total: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Not yet back: 4,850.00 EGP",
    ]);
  });

  it("does not label the cost Total Paid when part of it came back", () => {
    const labels = paymentFiguresOf({
      state: { moneyState: "partly_refunded", refundedMinor: 15000 },
      totalMajor: 5000,
      moneyArrived: true,
    }).map((row) => row.label);

    expect(labels).not.toContain("Total Paid");
    expect(labels).toContain("Order total");
  });

  it("stops at two figures when the whole order was refunded", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refunded", refundedMinor: 500000 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual(["Order total: 5,000.00 EGP", "Refunded: 5,000.00 EGP"]);
  });

  it("prints no remainder when the total is missing", () => {
    // "Remaining 0.00 EGP" over a total the page does not have would be a promise
    // it cannot keep, and a negative remainder is arithmetic on a figure that is
    // not there.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "partly_refunded", refundedMinor: 15000 },
          totalMajor: null,
          moneyArrived: true,
        })
      )
    ).toEqual(["Order total: \u2014", "Refunded: 150.00 EGP"]);
  });

  it("keeps one figure labelled from the log while nothing has come back", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "paid", refundedMinor: 0 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual(["Total Paid: 5,000.00 EGP"]);

    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "unpaid", refundedMinor: 0 },
          totalMajor: 5000,
          moneyArrived: false,
        })
      )
    ).toEqual(["Order total: 5,000.00 EGP"]);
  });

  it("reads the column only when the order has no log", () => {
    expect(
      figures(
        paymentFiguresOf({ state: null, totalMajor: 5000, moneyArrived: false })
      )
    ).toEqual(["Order total: 5,000.00 EGP"]);
  });
});

// The states where the buyer is owed money and the block used to print the total alone.
//
// The page told a buyer their refund "is still owed" or that the provider could not be
// read, and then printed one figure - what they paid - leaving them to work out that the
// number they were owed was that one. The partly refunded row printed its arithmetic; the
// owed rows printed none. One shape in every state is the fix, and the label is the half
// that has to stay honest: the page can compute the order's money that is not back, and it
// cannot compute the amount a decision reserved, because the buyer's payload carries no
// committed or reserved figure (ORDER_BUYER_REFUND_VIEW, order service).
describe("the figure a hand refund is owed under", () => {
  // The window the sentence layer already distinguishes, passed in rather than re-derived: both
  // windows read `refund_pending` in the fold, and the window is a column the log never sees.
  it("prints the amount as owed while a person still has to pay it", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_pending", refundedMinor: 8000 },
          totalMajor: 80,
          moneyArrived: true,
          refundHandPaid: true,
        })
      )
    ).toEqual(["Order total: 80.00 EGP", "Refund owed: 80.00 EGP"]);
  });

  it("keeps the returned label on the settled arms, where the money has gone back", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refunded", refundedMinor: 8000 },
          totalMajor: 80,
          moneyArrived: true,
        })
      )
    ).toEqual(["Order total: 80.00 EGP", "Refunded: 80.00 EGP"]);
  });
});

describe("the outstanding figure on a refund that is owed or unconfirmed", () => {
  it("prints what is not back on a refund the provider has not settled", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_pending", refundedMinor: 0 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual(["Total Paid: 5,000.00 EGP", "Not yet back: 5,000.00 EGP"]);
  });

  it("prints the same figure when the refund fell to a person", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_manual", refundedMinor: 0 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual(["Total Paid: 5,000.00 EGP", "Not yet back: 5,000.00 EGP"]);
  });

  it("names the confirmation gap on an unverified refund rather than the amount", () => {
    // "We cannot confirm" and "we do not know how much" are different sentences, and the
    // label has to say which one this is: the row knows how much of the order is not back,
    // and it does not know whether that money landed.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_unverified", refundedMinor: 0 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual(["Total Paid: 5,000.00 EGP", "Not confirmed back: 5,000.00 EGP"]);
  });

  it("takes the settled figure off the outstanding amount", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_unverified", refundedMinor: 15000 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual([
      "Order total: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Not confirmed back: 4,850.00 EGP",
    ]);
  });

  it("does not call the part a partial refund keeps owed", () => {
    // A partial refund is an agreement: the rest of the order stays with the shop and
    // nobody owes it. The label says Remaining, not Not yet back.
    const labels = paymentFiguresOf({
      state: { moneyState: "partly_refunded", refundedMinor: 15000 },
      totalMajor: 5000,
      moneyArrived: true,
    }).map((row) => row.label);

    expect(labels).toContain("Remaining");
    expect(labels).not.toContain("Not yet back");
  });

  it("says where the money is when a case the build reads as live is open, and keeps Remaining otherwise", () => {
    // The same figure, seven rows. A state the build names as a live case moves the word from the
    // arithmetic remainder to the party holding it. `closed` is filed away, and a state the build
    // cannot read - `in_review` is how the payload reports a live row in a status nothing writes,
    // and `awaiting_admin` is that status arriving raw - keeps the neutral word: the label would
    // otherwise be a claim about who holds the money, made from a state nothing can read.
    const labelOn = (caseState: string | null) =>
      paymentFiguresOf({
        state: { moneyState: "partly_refunded", refundedMinor: 15000 },
        totalMajor: 5000,
        moneyArrived: true,
        caseState,
      }).map((row) => row.label);

    expect(labelOn("awaiting_seller")).toContain("Still with the shop");
    expect(labelOn("awaiting_seller")).not.toContain("Remaining");
    expect(labelOn("open")).toContain("Still with the shop");
    expect(labelOn("decided")).toContain("Still with the shop");
    expect(labelOn("in_review")).toContain("Remaining");
    expect(labelOn("in_review")).not.toContain("Still with the shop");
    expect(labelOn("awaiting_admin")).toContain("Remaining");
    expect(labelOn("closed")).toContain("Remaining");
    expect(labelOn(null)).toContain("Remaining");
    // The figure is the same arithmetic under either word.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "partly_refunded", refundedMinor: 15000 },
          totalMajor: 5000,
          moneyArrived: true,
          caseState: "awaiting_seller",
        })
      )
    ).toEqual([
      "Order total: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Still with the shop: 4,850.00 EGP",
    ]);
  });

  it("moves the word only for the states the case model lists as live", () => {
    // A status added to the model must be decided here rather than joining the money word by
    // default: the list is the model's own, less the one status it lists as filed away.
    expect(CASE_STATES_WITH_SHOP).toEqual(["open", "awaiting_seller", "decided"]);
  });

  it("reads the row's own status when the order has no log", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: null,
          totalMajor: 5000,
          moneyArrived: true,
          refundStatus: "pending",
          settledMinor: 0,
        })
      )
    ).toEqual(["Total Paid: 5,000.00 EGP", "Not yet back: 5,000.00 EGP"]);

    expect(
      figures(
        paymentFiguresOf({
          state: null,
          totalMajor: 5000,
          moneyArrived: true,
          refundStatus: "manual",
          settledMinor: 20000,
        })
      )
    ).toEqual(["Total Paid: 5,000.00 EGP", "Not yet back: 4,800.00 EGP"]);
  });

  it("prints no outstanding figure on a cash order", () => {
    // The cancel path records a "manual" row for cash the seller is holding, so without
    // the guard a cash buyer reads "Not yet back 5,000.00 EGP" about money they never sent.
    // No log on purpose: the row's own "manual" is the only thing that could put a figure
    // here, so this is the shape that binds the guard.
    expect(
      figures(
        paymentFiguresOf({
          state: null,
          totalMajor: 5000,
          moneyArrived: false,
          refundStatus: "manual",
          settledMinor: 0,
          cashOnDelivery: true,
        })
      )
    ).toEqual(["Order total: 5,000.00 EGP"]);
  });

  it("prints no outstanding figure without a total to take it from", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_manual", refundedMinor: 0 },
          totalMajor: null,
          moneyArrived: true,
        })
      )
    ).toEqual(["Total Paid: \u2014"]);
  });
});

describe("the figure that names the bank on a chargeback loss", () => {
  // The bank's clawback is not the order's remainder. A chargeback can be for part of the
  // order, and on a partly settled loss `total - settled` is larger than what the bank
  // took - so the card printed a figure under "Taken back by your bank" that the bank
  // never took. The buyer's payload does not carry the bank's figure at all
  // (money-outcome.ts:52-56), which means the buyer's card cannot print one.
  const lossState = { moneyState: "partly_refunded", refundedMinor: 15000 } as const;

  it("prints no bank figure on a partly settled loss when the payload carries none", () => {
    expect(
      figures(
        paymentFiguresOf({
          state: lossState,
          totalMajor: 5000,
          moneyArrived: true,
          moneyOutcome: { kind: "taken_back_by_bank" },
        })
      )
    ).toEqual(["Order total: 5,000.00 EGP", "Refunded: 150.00 EGP"]);
  });

  it("prints no bank figure on a full loss when the payload carries none", () => {
    // The remainder is the whole payment here, and even that is only the bank's figure if
    // the chargeback was for the whole payment. The card cannot tell, so it does not say.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "paid", refundedMinor: 0 },
          totalMajor: 5000,
          moneyArrived: true,
          moneyOutcome: { kind: "taken_back_by_bank" },
        })
      )
    ).toEqual(["Total Paid: 5,000.00 EGP"]);
  });

  it("prints the bank's own figure, not the remainder, when the payload carries it", () => {
    // A reader that has the loss columns (a seller or admin payload) can name the amount.
    // 2,500.00 EGP is the loss; 4,850.00 EGP is the remainder, and the old code printed
    // that instead.
    expect(
      figures(
        paymentFiguresOf({
          state: lossState,
          totalMajor: 5000,
          moneyArrived: true,
          moneyOutcome: { kind: "taken_back_by_bank" },
          chargebackLostMinor: 250000,
        })
      )
    ).toEqual([
      "Order total: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Taken back by your bank: 2,500.00 EGP",
    ]);
  });

  it("still prints the remainder on an outcome that is not the bank's clawback", () => {
    // The guard is the outcome, not the presence of a loss figure: an owed refund keeps
    // its remainder even on a payload that happens to carry loss columns.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "refund_manual", refundedMinor: 15000 },
          totalMajor: 5000,
          moneyArrived: true,
          moneyOutcome: { kind: "owed" },
          chargebackLostMinor: 250000,
        })
      )
    ).toEqual([
      "Order total: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Not yet back: 4,850.00 EGP",
    ]);
  });
});

describe("what a cash-on-delivery buyer still has to hand over", () => {
  // The money block's cash sentence used to be a constant: "You pay when it arrives.", with no
  // figure, printed on a delivered order whose cash was never collected - a sentence that is
  // false once the parcel has arrived. It carries the order's own figure now and changes with
  // the delivery, so both arms are pinned here, and so is the arm that must print nothing.

  it("names the figure the courier will collect while the parcel is still coming", () => {
    expect(cashOwedLineFor({ totalMajor: 250, delivery: "not_arrived" })).toBe(
      "You'll pay the courier 250.00 EGP when it arrives.",
    );
  });

  it("says no collection is recorded once the parcel has arrived, and still names the figure", () => {
    // Not "you pay when it arrives": on a delivered order that sentence is false, and what is
    // true is a fact about the record rather than an accusation about the buyer.
    expect(cashOwedLineFor({ totalMajor: 250, delivery: "arrived" })).toBe(
      "You still owe the courier 250.00 EGP in cash: the payment has not been recorded as collected.",
    );
  });

  it("claims nothing about arrival when the caller cannot see the parcel", () => {
    // The arm a caller lands in when it has no delivery information. It names the figure and the
    // term and says nothing about the parcel: neither the courier promise nor "not recorded as
    // collected", which would be the strongest claim on the screen from the arm that knows least.
    expect(cashOwedLineFor({ totalMajor: 250, delivery: "unknown" })).toBe(
      "You'll pay 250.00 EGP in cash on delivery.",
    );
  });

  it("prints no sentence when the payload cannot price the order", () => {
    // No figure is better than a sentence with no number in it, and a zero total owes nothing.
    expect(cashOwedLineFor({ totalMajor: null, delivery: "not_arrived" })).toBeNull();
    expect(cashOwedLineFor({ totalMajor: 0, delivery: "arrived" })).toBeNull();
    expect(cashOwedLineFor({ totalMajor: undefined, delivery: "not_arrived" })).toBeNull();
  });

  it("says money came back when the order cannot be priced but some of it settled", () => {
    // The state that used to print the pay-on-delivery instruction over money that had already come
    // back: an unpriceable total meant no sentence here, and no sentence is not silence on this page
    // - the fold's "You pay when it arrives." is suppressed only when this selector answers. No
    // figure, because there is no priceable one, and the same sentence before and after the parcel.
    expect(cashOwedLineFor({ totalMajor: null, refundSettledMinor: 400000, delivery: "arrived" })).toBe(
      "Some of this order has already come back to you in cash.",
    );
    expect(cashOwedLineFor({ totalMajor: null, refundSettledMinor: 400000, delivery: "not_arrived" })).toBe(
      "Some of this order has already come back to you in cash.",
    );
  });

  it("still prints no sentence for an unpriceable total with nothing settled", () => {
    // The other side of that arm, and the one that keeps it honest: with nothing settled the buyer
    // may still owe the lot, so the pay-on-delivery instruction is not wrong there and this selector
    // must not suppress it. A settled figure of zero is not a figure that came back.
    expect(cashOwedLineFor({ totalMajor: null, refundSettledMinor: 0, delivery: "arrived" })).toBeNull();
    expect(cashOwedLineFor({ totalMajor: null, delivery: "arrived" })).toBeNull();
    expect(cashOwedLineFor({ totalMajor: undefined, refundSettledMinor: 0, delivery: "not_arrived" })).toBeNull();
  });
});

describe("the block's cash sentence comes from the selector, not from a constant", () => {
  // The arm that has a folded state used to return the figure-less constant. These two cases
  // are that arm: the same selector answers it, so the two arms cannot describe one cash order
  // two ways, and the delivered row stops saying "when it arrives".
  const codState = (over: Record<string, any> = {}) => ({
    moneyState: "unpaid" as const,
    paymentTerms: "cod" as const,
    headline: "placed" as const,
    delivery: "not_arrived" as const,
    ...over,
  });

  it("carries the order's figure on the arm with a folded state", () => {
    expect(paymentLineOf(codState(), { totalMajor: 250 })).toBe(
      "You'll pay the courier 250.00 EGP when it arrives.",
    );
  });

  it("says the cash was not recorded as collected on a delivered order", () => {
    expect(paymentLineOf(codState({ delivery: "arrived" as const }), { totalMajor: 250 })).toBe(
      "You still owe the courier 250.00 EGP in cash: the payment has not been recorded as collected.",
    );
  });

  it("takes the unknown arm through the folded state too, and claims nothing about arrival", () => {
    expect(paymentLineOf(codState({ delivery: "unknown" as const }), { totalMajor: 250 })).toBe(
      "You'll pay 250.00 EGP in cash on delivery.",
    );
  });

  it("subtracts the settled figure on the arm with a folded state, not only on the page's own line", () => {
    // The folded arm is the one that carries the money on a cash order with a log, and nothing
    // rendered it with a settled figure: passing zero there left every suite green.
    expect(paymentLineOf(codState({ delivery: "arrived" as const }), { totalMajor: 250, settledMinor: 10000 })).toBe(
      "You still owe the courier 150.00 EGP in cash: the payment has not been recorded as collected.",
    );
  });

  it("says the full price came back, through the folded arm, when the settled figure covers the order", () => {
    // Re-pinned 14 Dec, ruled: silence here was the failure, not the fix. The fold reads a cash
    // order as unpaid for its whole life, so the headline printed "You pay when it arrives." while
    // the row's settled figure covered the price and the refund line stayed silent on a cash row -
    // the buyer told to hand over money that had already come back. These two cases used to expect
    // null. The block now answers with the code the headline's cash instruction carries, which is
    // what lets the page suppress that instruction rather than print both.
    expect(paymentLineOf(codState({ delivery: "arrived" as const }), { totalMajor: 250, settledMinor: 30000 })).toBe(
      "Nothing left to pay: the full 250.00 EGP came back to you in cash.",
    );
    expect(paymentLineOf(codState(), { totalMajor: 250, settledMinor: 25000 })).toBe(
      "Nothing left to pay: the full 250.00 EGP came back to you in cash.",
    );
  });

  it("says nothing on a cash order the payload cannot price", () => {
    expect(paymentLineOf(codState(), { totalMajor: null })).toBeNull();
  });
});

describe("what the courier collects is the net of a settled refund", () => {
  // `order.total` is major and `refundSettledMinor` is minor, so the subtraction has to happen in
  // one unit and convert once: a subtraction across the two leaves every intermediate magnitude
  // plausible, which is why nothing downstream refuses it. The cases pin both units at once by
  // using a total and a settled figure that would read correctly under the wrong arithmetic.

  it("subtracts a settled refund from the total, in minor units, and converts once", () => {
    // 437.25 major is 43725 minor; 12345 minor settled leaves 31380 minor, which is 313.80.
    // Reading 12345 as major would print nothing; reading 437.25 as minor would print 437.24.
    expect(cashOwedLineFor({ totalMajor: 437.25, refundSettledMinor: 12345, delivery: "not_arrived" })).toBe(
      "You'll pay the courier 313.80 EGP when it arrives.",
    );
    expect(cashOwedLineFor({ totalMajor: 437.25, refundSettledMinor: 12345, delivery: "arrived" })).toBe(
      "You still owe the courier 313.80 EGP in cash: the payment has not been recorded as collected.",
    );
  });

  it("names what came back when a settled refund covers the total, rather than a negative", () => {
    // Re-pinned 14 Dec: this case used to expect null, and null was the bug. The floor still
    // decides that nothing is owed - what changed is that nothing owed now gets a sentence saying
    // so instead of leaving the headline's "you pay when it arrives" as the only line on screen.
    expect(cashOwedLineFor({ totalMajor: 250, refundSettledMinor: 25000, delivery: "not_arrived" })).toBe(
      "Nothing left to pay: the full 250.00 EGP came back to you in cash.",
    );
    // Exceeding it, which a hand payout on a stale figure can leave behind, names the price rather
    // than the excess: the sentence is about the order, and the floor is what stops it asking the
    // buyer for money the shop owes them.
    expect(cashOwedLineFor({ totalMajor: 250, refundSettledMinor: 30000, delivery: "arrived" })).toBe(
      "Nothing left to pay: the full 250.00 EGP came back to you in cash.",
    );
  });

  it("does not subtract a reservation, only money that moved", () => {
    // The caller passes the settled column. This case states the contract at the selector: what
    // is handed in is subtracted as-is, and a caller that passed `refundedMinor` would be
    // subtracting a reservation - the buyer still owes that cash and gets the reservation back
    // separately. The page passes `refundSettledMinor`, pinned in its own spec.
    expect(cashOwedLineFor({ totalMajor: 250, refundSettledMinor: 0, delivery: "not_arrived" })).toBe(
      "You'll pay the courier 250.00 EGP when it arrives.",
    );
  });
});

// The decision not to hoist the cash branch, pinned as a case rather than a conversation.
//
// `paymentLineEntryOf` answers the cash sentence from inside `moneyState === "unpaid"`, and a
// cash order is unpaid until the receipt is confirmed - so a delivered, unconfirmed one already
// gets "has not been recorded as collected" from that arm, and no hoist is needed. Hoisting it
// above the unpaid check leaves the whole suite green today, and would make a cash order whose
// receipt WAS confirmed print that sentence: a claim about the record that the record
// contradicts. This case is what stops the next person taking the shortcut.
describe("a cash order whose money state is paid", () => {
  it("gets no cash sentence, because the receipt is already accounted for", () => {
    expect(
      paymentLineOf(
        { moneyState: "paid", headline: "delivered", paymentTerms: "cod", delivery: "arrived" },
        { totalMajor: 500, settledMinor: 0 },
      ),
    ).toBeNull();
  });
});

describe("the settled column is the money that moved, and it wins over the fold", () => {
  // Row 1880. The fold's `refundedMinor` adds up what each refund EVENT committed, so on a row
  // whose refund was recorded but whose money moved by less, it holds the commitment - 300.00
  // printed over a settled column of 150.00 told the buyer 300 came back when 150 did. The column
  // is the figure that actually moved (`refundSettledMinor`), so a present column wins.
  it("takes the column on a hand-paid row, not the commitment the fold added up", () => {
    const printed = figures(
      paymentFiguresOf({
        state: { moneyState: "refund_pending", refundedMinor: 30000 },
        totalMajor: 5000,
        moneyArrived: true,
        refundHandPaid: true,
        settledMinor: 15000,
      })
    );
    expect(printed).toContain("Refund owed: 150.00 EGP");
    expect(printed).not.toContain("Refund owed: 300.00 EGP");
  });

  it("takes the column on a provider refund, where the two disagree the same way", () => {
    const printed = figures(
      paymentFiguresOf({
        state: { moneyState: "partly_refunded", refundedMinor: 30000 },
        totalMajor: 5000,
        moneyArrived: true,
        settledMinor: 15000,
      })
    );
    expect(printed).toContain("Refunded: 150.00 EGP");
    expect(printed).not.toContain("Refunded: 300.00 EGP");
  });

  it("keeps the fold's figure on a row that carries no column at all", () => {
    // The fallback is part of the fix: a row written before the column existed has no marker, and
    // its fold is the only evidence of the refund. Absent is not zero, so this row is not read as
    // "nothing moved" - which is what a fix that silenced both figures would have done.
    const printed = figures(
      paymentFiguresOf({
        state: { moneyState: "partly_refunded", refundedMinor: 15000 },
        totalMajor: 5000,
        moneyArrived: true,
        settledMinor: null,
      })
    );
    expect(printed).toContain("Refunded: 150.00 EGP");
  });
});

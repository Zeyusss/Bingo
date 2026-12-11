// The figures under the payment block's sentence.
//
// The block printed `orders.total` under a label chosen from the column's
// `status === "Paid"`. On a partly refunded order that put "Total Paid 5,000.00 EGP"
// under "150.00 EGP of 5,000.00 EGP has been refunded" - the buyer doing the
// subtraction the page should have done. These cases pin the three figures, the
// conversion between the column's major units and the log's minor ones, and the
// figures that must not print when the number behind them is missing.
import { paymentFiguresOf } from "@packages/utils/payment-copy";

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

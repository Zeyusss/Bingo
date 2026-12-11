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
      "Total Paid: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Remaining: 4,850.00 EGP",
    ]);
  });

  it("keeps Total Paid on the total and shows the subtraction beside it", () => {
    // This case used to assert the opposite: the total's label flipped to "Order total"
    // the moment a refund figure printed, which answered the duplication by renaming the
    // row rather than by showing the subtraction. With Refunded and Remaining in the same
    // block the three rows are the arithmetic on one payment, so the top row keeps the
    // words the buyer paid under. The unpaid order still says "Order total" - that is a
    // different fact and another case pins it.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "partly_refunded", refundedMinor: 15000 },
          totalMajor: 5000,
          moneyArrived: true,
        })
      )
    ).toEqual([
      "Total Paid: 5,000.00 EGP",
      "Refunded: 150.00 EGP",
      "Remaining: 4,850.00 EGP",
    ]);
  });

  it("prints the larger figure when the row is ahead of the fold", () => {
    // The row's column is maintained by every write that moves money; the fold only sees
    // the writes that append an event. A fold of 150.00 beside a row that settled 200.00
    // is the same refund understated, and the buyer is owed the larger of the two.
    expect(
      figures(
        paymentFiguresOf({
          state: { moneyState: "partly_refunded", refundedMinor: 15000 },
          totalMajor: 5000,
          moneyArrived: true,
          settledMinor: 20000,
        })
      )
    ).toEqual([
      "Total Paid: 5,000.00 EGP",
      "Refunded: 200.00 EGP",
      "Remaining: 4,800.00 EGP",
    ]);
  });

  it("never sums the two records of the same refund", () => {
    // One Refunded row, and it is the larger figure rather than the fold plus the row:
    // 350.00 would be money that never moved, and two rows would invite the reader to add
    // them.
    const rows = paymentFiguresOf({
      state: { moneyState: "partly_refunded", refundedMinor: 15000 },
      totalMajor: 5000,
      moneyArrived: true,
      settledMinor: 20000,
    }).filter((row) => row.label === "Refunded");

    expect(rows).toEqual([{ label: "Refunded", value: "200.00 EGP" }]);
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
    ).toEqual(["Total Paid: 5,000.00 EGP", "Refunded: 5,000.00 EGP"]);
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
    ).toEqual(["Total Paid: \u2014", "Refunded: 150.00 EGP"]);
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
      "Total Paid: 5,000.00 EGP",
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

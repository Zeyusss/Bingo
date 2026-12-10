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

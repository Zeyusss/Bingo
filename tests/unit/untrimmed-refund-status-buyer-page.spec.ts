// The buyer's money block on a status column that carries whitespace.
//
// `orders.refundStatus` is read through `stateOf` (packages/utils/refund-in-flight.ts) wherever it
// decides a sentence or a figure. Three reads were raw equalities: `money-outcome.ts:81` for an open
// dispute, and `payment-copy.ts:507` and `:628` for a settled marker and a part-refunded remainder
// nobody could read. A padded column missed all three, and what it produced was a wrong sentence
// about the buyer's money rather than a missing one.
import { moneyOutcomeOf } from "@packages/utils/money-outcome";
import { paymentFiguresOf } from "@packages/utils/payment-copy";

const figures = (rows: { label: string; value: string }[]) =>
  rows.map((row) => `${row.label}: ${row.value}`);

describe("the buyer's money block reads the status through the one normaliser", () => {
  it("names an open dispute on a padded status, rather than falling through to the money state", () => {
    // Raw, "disputed " is not "disputed": the arm is missed, the switch on the money state answers
    // instead, and a buyer whose bank is still deciding is told the money is owed to them.
    for (const refundStatus of ["disputed", "disputed ", " disputed", "disputed\t"]) {
      expect({ refundStatus, outcome: moneyOutcomeOf({ refundStatus, moneyState: "refund_pending" }) }).toEqual({
        refundStatus,
        outcome: { kind: "disputed_open" },
      });
    }
  });

  it("relabels the cost and prints what moved on a padded unverified row with a settled figure", () => {
    // The row says a refund settled and the column says nobody could confirm it. Raw, the label stays
    // "Total Paid: 5,000.00 EGP" with no figure for the money that moved, so the block reads as an
    // order paid in full with nothing back; read through the normaliser the cost becomes the order
    // total and the settled figure is named.
    const rows = paymentFiguresOf({
      state: null,
      refundStatus: "unverified ",
      settledMinor: 10000,
      totalMajor: 5000,
      moneyArrived: true,
    });

    expect(figures(rows)).toEqual(["Order total: 5,000.00 EGP", "Refunded: 100.00 EGP"]);
  });

  it("prints no outstanding figure on a padded unverified part-refund", () => {
    // `total - settled` is a figure a buyer can only read as money still due, and on this row the
    // status says the remainder cannot be read. Raw, the outstanding row prints 4,850.00 EGP beside a
    // sentence saying nobody knows; read through the normaliser, the figure is withheld.
    const rows = paymentFiguresOf({
      state: { moneyState: "partly_refunded", refundedMinor: 15000 },
      refundStatus: "unverified ",
      totalMajor: 5000,
      moneyArrived: true,
    });

    expect(figures(rows)).toEqual(["Order total: 5,000.00 EGP", "Refunded: 150.00 EGP"]);
  });
});

// The buyer's money block on a status column that carries whitespace.
//
// `orders.refundStatus` is read through `stateOf` (packages/utils/refund-in-flight.ts) wherever it
// decides a sentence or a figure. Three reads were raw equalities: `money-outcome.ts:81` for an open
// dispute, and two arms of the figure builder that is now `buyerMoneyBlockOf` - a settled marker and
// a part-refunded remainder nobody could read. A padded column missed all three, and what it produced
// was a wrong sentence about the buyer's money rather than a missing one.
import { moneyOutcomeOf } from "@packages/utils/money-outcome";
import { buyerMoneyBlockOf, type BuyerMoneyBlock, type BuyerMoneyRow } from "@packages/utils/buyer-money-block";
import { PARTIAL_REFUND_UNCONFIRMED_LINE, REFUND_UNVERIFIED_SENTENCE } from "@packages/utils/refund-copy";
import { refundViewOf } from "@packages/utils/refund-status";

/** The block as the buyer reads it: each line's label and figure, in the order they print. */
const figures = (block: BuyerMoneyBlock) =>
  block.lines.map((line) => (line.kind === "cash" ? line.sentence : `${line.label} ${line.value}`));

describe("the buyer's money block reads the status through the one normaliser", () => {
  it("names an open dispute on a padded status, rather than falling through to the money state", () => {
    // Raw, "disputed " is not "disputed": the arm is missed, the switch on the money state answers
    // instead, and a buyer whose bank is still deciding is told the money is owed to them.
    for (const refundStatus of ["disputed", "disputed ", " disputed", "disputed\t"]) {
      expect({ refundStatus, outcome: moneyOutcomeOf({ refundStatus, moneyState: "refund_pending", refundedMinor: null, refundSettledMinor: null, totalMajor: null, refundUnattributedAt: null }) }).toEqual({
        refundStatus,
        outcome: { kind: "disputed_open" },
      });
    }
  });

  it("prints what moved on a padded unverified row with a settled figure", () => {
    // The row says a refund settled and the column says nobody could confirm it. Raw, the settled
    // marker is missed and the block reads as an order paid in full with nothing back; read through
    // the normaliser the settled figure is named beside the sentence that says it is unconfirmed.
    const row: BuyerMoneyRow = { total: 5000, refundStatus: "unverified ", refundSettledMinor: 10000, paid: true };
    const view = refundViewOf({ refundStatus: row.refundStatus, refundSettledMinor: row.refundSettledMinor, total: row.total });
    const block = buyerMoneyBlockOf(row, view);

    // The status is the half the padding breaks: read raw, "unverified " is no status at all, the
    // reader falls through to the partial arm and the buyer is told part of the order came back when
    // what the row records is that nobody could reach the provider. The figures survive either read,
    // which is why the sentence is asserted here beside them.
    expect(view).toMatchObject({ kind: "status", status: "unverified" });
    expect(block.sentence).toBe(REFUND_UNVERIFIED_SENTENCE);
    expect(figures(block)).toEqual(["Total Paid: 5,000.00 EGP", "Refunded 100.00 EGP"]);
  });

  it("prints no outstanding figure on a padded unverified part-refund", () => {
    // `total - settled` is a figure a buyer can only read as money still due, and on this row the
    // status says the remainder cannot be read. Raw, the outstanding line prints 4,850.00 EGP beside
    // a sentence saying nobody knows; read through the normaliser, the figure is withheld.
    const row: BuyerMoneyRow = {
      total: 5000,
      refundStatus: "unverified ",
      refundedMinor: 15000,
      refundSettledMinor: 15000,
      moneyState: "partly_refunded",
      paid: true,
    };
    const view = refundViewOf({
      refundStatus: row.refundStatus,
      refundSettledMinor: row.refundSettledMinor,
      total: row.total,
      state: { moneyState: row.moneyState },
    });
    const block = buyerMoneyBlockOf(row, view);

    expect(view).toMatchObject({ kind: "status", status: "unverified" });
    expect(block.sentence).toBe(PARTIAL_REFUND_UNCONFIRMED_LINE);
    expect(figures(block)).toEqual(["Total Paid: 5,000.00 EGP", "Refunded 150.00 EGP"]);
    expect(block.lines.some((line) => line.kind === "remaining" || line.kind === "owed")).toBe(false);
  });
});

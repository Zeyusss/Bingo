// Row 3918's read side: the obligation is `committedMinor - refundedMinor`, and the cap column is
// its second name for the same quantity. Every writer that prices both writes them from one
// expression in one write, so where the column is priced it stays the figure. The log answers only
// where the column cannot - and the rows that reach it are the two case-decision arms that append a
// commitment without pricing a cap: `case-decision.ts:3114`, which appends on `pending ||
// manual_pending` while the cap is written only on `manual_pending` (`:3067`), and `:3456`, which
// appends with an empty `data` and no cap in its block.
//
// The rule is deliberately not retroactive: no row that prints a figure today may print a different
// one after it. That is what the third case below pins.
import { owedFromLogMinor, refundOwedReading } from "@packages/utils/order-status";
import { orderPaymentSummary } from "../../apps/seller-ui/src/shared/utils/order-payment-summary";

const row = (over: Record<string, any> = {}) => ({
  status: "Delivered",
  total: 500,
  refundStatus: "manual",
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundSettledBaseMinor: null,
  refundUnattributedAt: null,
  ...over,
});

describe("the owed reading, when the column cannot price the row", () => {
  it("prices a row from the log where the log committed a figure and the column has none", () => {
    // The shape the decision arms leave: no cap on the row, `refund_committed` in the log. 30.00
    // committed, 10.00 already back, 20.00 still owed.
    const reading = refundOwedReading(row({ refundOwedMinor: null }), {
      committedMinor: 3000,
      refundedMinor: 1000,
    });

    expect(reading).toEqual({ kind: "priced", owedMinor: 2000 });
  });

  it("still answers unpriced on a row the log never priced, which is every row written before the append existed", () => {
    expect(refundOwedReading(row({ refundOwedMinor: null }), null)).toEqual({ kind: "unpriced" });
    expect(refundOwedReading(row({ refundOwedMinor: null }), { committedMinor: null, refundedMinor: 0 })).toEqual({
      kind: "unpriced",
    });
    // And with no log passed at all, which is every caller that has not been given one.
    expect(refundOwedReading(row({ refundOwedMinor: null }))).toEqual({ kind: "unpriced" });
  });

  it("answers the same on a row the clear priced, with and without the log passed", () => {
    // The clear that records a person's figure WRITES the cap (`cases.ts:3050`, `refundOwedMinor:
    // owedMinor`) in the same write that gates its append, so that row has a column to price and the
    // fallback must never reach it. The route that nulls the cap is `clearRefundOwed`
    // (`cases.ts:3541`), a different function, and it appends no commitment at all.
    //
    // Measured rather than argued: this row answers 2000 both ways, which is why the seller's
    // sentence on a cleared row is unchanged by this cut.
    const withLog = refundOwedReading(row({ refundOwedMinor: 2000 }), {
      committedMinor: 3000,
      refundedMinor: 1000,
    });
    const withoutLog = refundOwedReading(row({ refundOwedMinor: 2000 }));

    expect(withLog).toEqual({ kind: "priced", owedMinor: 2000 });
    expect(withoutLog).toEqual(withLog);
  });

  it("keeps the column's figure wherever the column is priced, whatever the log says", () => {
    // Both priced: the writers that price both use one expression in one write, so a preference
    // between them could only choose between two equal numbers - and on a row where they were made
    // to disagree, changing the printed figure is the one thing this cut must not do.
    const reading = refundOwedReading(row({ refundOwedMinor: 5000 }), {
      committedMinor: 9000,
      refundedMinor: 1000,
    });

    expect(reading).toEqual({ kind: "priced", owedMinor: 5000 });
  });

  it("answers none when the log's commitment is fully covered, rather than priced at nothing", () => {
    expect(
      refundOwedReading(row({ refundOwedMinor: null }), { committedMinor: 3000, refundedMinor: 3000 }),
    ).toEqual({ kind: "none" });
  });

  it("leaves the verification and terminal states ahead of the log, as they are ahead of the cap", () => {
    expect(refundOwedReading(row({ refundOwedMinor: null, refundStatus: "unverified" }), {
      committedMinor: 3000,
      refundedMinor: 0,
    })).toEqual({ kind: "verifying" });
    expect(refundOwedReading(row({ refundOwedMinor: null, refundStatus: "refunded" }), {
      committedMinor: 3000,
      refundedMinor: 0,
    })).toEqual({ kind: "none" });
  });

  it("answers null from the log when no commitment carried a figure, which is not a zero", () => {
    expect(owedFromLogMinor(null)).toBeNull();
    expect(owedFromLogMinor({ committedMinor: null })).toBeNull();
    expect(owedFromLogMinor({ committedMinor: 3000, refundedMinor: 1000 })).toBe(2000);
    expect(owedFromLogMinor({ committedMinor: 3000, refundedMinor: 5000 })).toBe(0);
  });
});

describe("the seller's sentence on that row", () => {
  it("names the figure on a row the log priced and the column did not, instead of saying no amount is recorded", () => {
    const priced = orderPaymentSummary(
      row({ refundOwedMinor: null }),
      true,
      { headline: "delivered", committedMinor: 3000, refundedMinor: 1000 } as any,
    );

    expect(priced.owed).toBe(20);
    // The sentence, pinned rather than the number alone: a right figure under the old sentence is
    // the failure a seller would notice. Before this cut this row read "refund needs a person" with
    // no amount; the log now prices it, so the card names it and says it has not been sent.
    expect(priced.statusText).toBe("Delivered, refund requested");
    expect(priced.note).toBe(
      "This refund has not been sent yet, so it is not counted as money returned.",
    );
  });

  it("keeps the sentence it prints today on a row the log never priced", () => {
    const unpriced = orderPaymentSummary(row({ refundOwedMinor: null }), true);

    expect(unpriced.owed).toBeUndefined();
    // Byte-identical to what this arm printed before the cut. Improving this sentence here would
    // give a reviewer a second thing to argue about in a diff that is about the other arm.
    expect(unpriced.statusText).toBe("Delivered, refund needs a person");
    expect(unpriced.note).toBe(
      "This row records no amount for this order's refund, so this card does not name one. A refund sent from it is priced from the order or the case behind it. Check the order before sending anything: the refund may already have gone back.",
    );
  });
});

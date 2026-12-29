// The reader that prices money reads the columns when the fold is silent - and never when the row
// says it cannot be priced.
//
// The fixture: an order the buyer paid, 300.00, with 120.00 settled back through a replaced session
// and no event in the log that carries it. The fold answers what this order's writers did, and on
// that row it says `unpaid` - so the seller's page read an order with money back on it as never
// paid. The columns answer the other question, and they are the ones that record a movement.
//
// Three boundaries, each a case below: the columns only speak where the fold is silent; the
// unattributed mark silences them; and a row the fold already answered is never re-read.
import { columnsArePriceable, columnsSpeakForMoney, moneyOutcomeOf, paidForSeller } from "../../packages/utils/money-outcome";
import { readHeadlineForOrder } from "../../packages/utils/order-headline-for-order";

// The measured fixture, at the figures the verifier used.
// Every money parameter is stated, because they are required: a caller that could omit one would
// fall back to the fold's answer with nothing red, which is the hole this cut closes.
const paid = {
  moneyState: "unpaid" as const,
  refundStatus: null,
  refundedMinor: 0,
  refundSettledMinor: 12_000,
  totalMajor: 300,
  refundUnattributedAt: null,
};

describe("money the columns record, when the fold has not caught up", () => {
  it("answers given back, not not-charged, on a paid order with money settled back", () => {
    // Before this the buyer's money line answered `not_charged` and the seller's page answered
    // "not paid", on an order the buyer had paid and the provider had partly returned.
    expect(moneyOutcomeOf(paid)).toEqual({ kind: "given_back", inFull: false });
  });

  it("answers given back in full when the settled figure reaches the total", () => {
    expect(moneyOutcomeOf({ ...paid, refundSettledMinor: 30_000 })).toEqual({ kind: "given_back", inFull: true });
  });

  it("answers owed when the money is committed and has not been sent", () => {
    // Committed and not settled: the money is still the platform's to send, which is `owed` and
    // not `given_back` - the columns say a movement was promised, not that one happened.
    expect(moneyOutcomeOf({ ...paid, refundSettledMinor: 0, refundedMinor: 12_000 })).toEqual({ kind: "owed" });
  });

  it("does not price a column the row says cannot be priced", () => {
    // `refundUnattributedAt` means nobody knows whether this money moved. Reading the figure anyway
    // would answer "given back" for money that may never have left, so the fold's silence stands.
    expect(moneyOutcomeOf({ ...paid, refundUnattributedAt: "2026-12-25T00:00:00Z" })).toEqual({ kind: "not_charged" });
  });

  it("changes nothing on a row the fold already answered", () => {
    // The narrow trigger: `unpaid` alone. A row the fold says was paid, or refunded, or is owed
    // keeps exactly the answer it had, whatever its columns carry.
    const columns = { refundedMinor: 12_000, refundSettledMinor: 12_000, totalMajor: 300, refundUnattributedAt: null };
    expect(moneyOutcomeOf({ moneyState: "paid", ...columns })).toEqual({ kind: "with_the_shop" });
    expect(moneyOutcomeOf({ moneyState: "partly_refunded", ...columns })).toEqual({ kind: "given_back", inFull: false });
    expect(moneyOutcomeOf({ moneyState: "refund_pending", ...columns })).toEqual({ kind: "owed" });
  });

  it("leaves a row with nothing recorded exactly as it was", () => {
    expect(moneyOutcomeOf({ moneyState: "unpaid", refundedMinor: 0, refundSettledMinor: 0, totalMajor: 300, refundUnattributedAt: null }))
      .toEqual({ kind: "not_charged" });
  });
});

describe("what a seller's page is allowed to call paid", () => {
  it("calls the measured fixture paid, because the columns record the money that came in", () => {
    expect(paidForSeller({ ...paid })).toBe(true);
  });

  it("still calls an ordinary paid order paid, and an unpaid one unpaid", () => {
    expect(paidForSeller({ moneyState: "paid", refundedMinor: null, refundSettledMinor: null, refundUnattributedAt: null })).toBe(true);
    expect(paidForSeller({ moneyState: "unpaid", refundedMinor: 0, refundSettledMinor: 0, refundUnattributedAt: null })).toBe(false);
  });

  it("calls a row paid on the committed figure alone, because a reservation is money promised", () => {
    // The column arm is a disjunction and only its first term had a case: delete `refundedMinor > 0`
    // from it and the rest of this suite stayed green. An arm of a money predicate with nothing that
    // reds when it goes is an arm nothing holds.
    expect(
      paidForSeller({ moneyState: "unpaid", refundedMinor: 12_000, refundSettledMinor: 0, refundUnattributedAt: null }),
    ).toBe(true);
  });

  it("does not call a row paid on a column the row says cannot be priced", () => {
    expect(paidForSeller({ ...paid, refundUnattributedAt: "2026-12-25T00:00:00Z" })).toBe(false);
  });

  it("leaves every word the fold names alone", () => {
    // A cancellation, a dispute and a provider refund the fold could not verify are facts only the
    // log carries, and the columns must not turn any of them into "paid".
    for (const state of ["refunded", "partly_refunded", "disputed", "refund_unverified", "refund_manual"]) {
      expect(paidForSeller({ moneyState: state, refundSettledMinor: 12_000, refundedMinor: 12_000, refundUnattributedAt: null })).toBe(false);
    }
  });
});

// The funnel every order screen reads through, not the reader in isolation. `readHeadlineForOrder`
// builds the refund facts from the order row, and a field it forgets to hand over is a field the
// money outcome never sees: the reader is right and the screen is still wrong. Both reviewers
// measured exactly that at this head - the funnel carried `refundSettledMinor` and `total` and
// dropped the mark - so the case that guards it has to sit here rather than on the helper.
describe("the headline funnel hands the money reader the columns it needs", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: "64b7f0f0f0f0f0f0f0f0f0f0",
    status: "Paid",
    deliveryStatus: "Delivered",
    paymentMethod: "Credit Card",
    total: 200,
    refundStatus: null,
    refundedMinor: 0,
    // 200.00 settled back, at the row's own total, on a row whose log says nothing moved.
    refundSettledMinor: 20_000,
    refundUnattributedAt: null,
    ...over,
  });
  // The fold says nothing went back. Only the columns record the refund, which is the shape this
  // cut exists for.
  const unpaidFold = { moneyState: "unpaid", unknownKinds: [] } as never;
  const buyer = (over: Record<string, unknown> = {}) =>
    readHeadlineForOrder(row(over) as never, unpaidFold, null, false, undefined, "buyer");

  it("says the refund is complete when the columns record it, so the case below measures the mark", () => {
    // The control. Without it, a case asserting "no completion sentence" would pass on a funnel
    // that dropped the settled figure too, and prove nothing about the mark.
    const view = buyer();
    expect(view.sentence).toContain("refund is complete");
    expect(view.buyerUpdate).toBe(true);
  });

  it("does not say the refund is complete on a row whose figures cannot be priced", () => {
    // The mark says money moved and the row cannot say how much. Read as a whole it printed "The
    // refund is complete" over a movement nobody had confirmed - and the reader would have been
    // right about the fields it was handed, which is why this case drives the funnel.
    const view = buyer({ refundUnattributedAt: "2026-12-20T00:00:00Z" });
    expect(view.sentence).not.toContain("refund is complete");
    expect(view.buyerUpdate).toBe(false);
  });
});

// The decision the two readers used to make separately: WHEN the columns may speak. Each wrote the
// same trigger in its own file - `moneyState === "unpaid"` and the mark - so the rule existed twice
// and a third reader would have written it a third time. The divergent row below is the only state
// that can prove the choice: on a row where both sources agree, either implementation passes.
describe("one decision about which source speaks, and two questions asked of it", () => {
  it("lets the columns speak on the divergent row, and both readers answer from them", () => {
    // Fold `unpaid`, 120.00 settled back, no mark: the state the verifier measured on the stack.
    expect(columnsSpeakForMoney(paid)).toBe(true);
    // The seller's question: did money arrive? Yes, the columns record it.
    expect(paidForSeller(paid)).toBe(true);
    // The buyer's question: what happened to it? It came in and part went back.
    expect(moneyOutcomeOf(paid)).toEqual({ kind: "given_back", inFull: false });
  });

  it("does not let the mark be overridden by either reader", () => {
    const marked = { ...paid, refundUnattributedAt: "2026-12-25T00:00:00Z" };
    expect(columnsSpeakForMoney(marked)).toBe(false);
    expect(paidForSeller(marked)).toBe(false);
    expect(moneyOutcomeOf(marked)).toEqual({ kind: "not_charged" });
  });

  it("does not let a fold that answered be re-read by either reader", () => {
    for (const moneyState of ["paid", "partly_refunded", "refund_pending", "refunded"] as const) {
      expect(columnsSpeakForMoney({ ...paid, moneyState })).toBe(false);
    }
  });

  it("asks the mark's question alone on the reader whose fold is silent by construction", () => {
    // `paidForSeller` returns for every state except `unpaid`, so the state clause of the whole
    // predicate can never fire on that path - it was a clause nobody could reach and no case could
    // assert. The narrow predicate is the only term that decides the seller's badge, so both of its
    // branches are reachable from that reader and both are asserted here.
    expect(columnsArePriceable({ refundUnattributedAt: null })).toBe(true);
    expect(columnsArePriceable({ refundUnattributedAt: "2026-12-25T00:00:00Z" })).toBe(false);

    expect(paidForSeller(paid)).toBe(true);
    expect(paidForSeller({ ...paid, refundUnattributedAt: "2026-12-25T00:00:00Z" })).toBe(false);
  });

  it("keeps the state clause live in the reader that can reach it", () => {
    // The whole predicate still has both clauses doing work in `moneyOutcomeOf`, where the fold may
    // name any state. That is why the clause stays rather than being deleted from it.
    expect(columnsSpeakForMoney({ moneyState: "paid", refundUnattributedAt: null })).toBe(false);
    expect(columnsSpeakForMoney({ moneyState: "refunded", refundUnattributedAt: null })).toBe(false);
    expect(columnsSpeakForMoney({ moneyState: "unpaid", refundUnattributedAt: null })).toBe(true);
    expect(columnsSpeakForMoney({ moneyState: "unpaid", refundUnattributedAt: "2026-12-25T00:00:00Z" })).toBe(false);
  });

  it("speaks for neither reader when the columns record nothing", () => {
    const empty = { ...paid, refundedMinor: 0, refundSettledMinor: 0 };
    expect(columnsSpeakForMoney(empty)).toBe(true);
    // The trigger says the columns may speak; they then say nothing arrived, which is the fold's
    // answer too - so a reader cannot use this predicate as "money moved".
    expect(paidForSeller(empty)).toBe(false);
    expect(moneyOutcomeOf(empty)).toEqual({ kind: "not_charged" });
  });
});

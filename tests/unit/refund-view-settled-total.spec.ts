// What the buyer is told when the settled figure is the whole order.
//
// Two writers leave a row with the money recorded and no status naming it: the
// CASE_MOVED recovery writes the committed figure and the settled marker with no
// status write at all, and the admin clear of an unattributed refund writes the
// figure and no marker until a later named refund lifts it to the total. Every arm
// of the page's refund chain asked a column first, so that row printed Paid and a
// total and said nothing about money that had gone back.
//
// The other half of the same defect is the row that does carry a status: a
// manual_pending row whose settled figure has reached its total said "the money is
// still owed to you" over the full amount coming back. The figure is the fact that
// moved, so it outranks a status that says it did not.
//
// These cases pin the resolver both screens read - the order page for the sentence
// and the order list for the label - and the guards that keep a cash order and a
// chargeback out of it.
import {
  partialRefundLabel,
  refundCaveatOf,
  refundStatusOf,
  refundViewOf,
  refundWordsFor,
} from "../../apps/user-ui/src/shared/refund-status";
import { refundLabelFor, refundLineFor } from "../../packages/utils/refund-copy";

const card = { status: "Paid", paymentMethod: "Credit Card", total: 500 };

// The shape: all 500 came back, no status names it.
const settledInFull = { ...card, refundSettledMinor: 50000, refundStatus: null };

describe("a settled figure at the order's total with no status", () => {
  it("gets the refunded sentence, the copy module's own, not new copy", () => {
    const view = refundViewOf(settledInFull);
    expect(view.kind).toBe("settled");
    if (view.kind !== "settled") throw new Error("unreachable");
    expect(view.line).toBe(refundLineFor("refunded", "card", { moneyBack: true }));
    expect(view.label).toBe(refundLabelFor("refunded"));
  });

  it("gives the list the same answer, instead of nothing", () => {
    // Before this the list said null here while the page said nothing either, and the
    // buyer's only record of the money was their own statement.
    expect(refundWordsFor(settledInFull)).toBe(refundLabelFor("refunded"));
  });

  it("keeps the cash sentence on a row the payload marks as hand-paid", () => {
    const view = refundViewOf({ ...settledInFull, refundMethod: "cash" });
    if (view.kind !== "settled") throw new Error("unreachable");
    expect(view.line).toBe(refundLineFor("refunded", "cash"));
    // The card wording is a promise about a statement, and no statement will show
    // money handed over at a counter.
    expect(view.line).not.toContain("5 to 10 business days");
  });
});

describe("a status that says the money has not come back, beside a full settlement", () => {
  it("prints the refunded sentence, not the still-owed one", () => {
    // The row that held manual_pending with the marker at its total: the sentence
    // above the figure contradicted the figure.
    const view = refundViewOf({ ...settledInFull, refundStatus: "manual_pending" });
    expect(view.kind).toBe("settled");
    if (view.kind !== "settled") throw new Error("unreachable");
    expect(view.line).toBe(refundLineFor("refunded", "card", { moneyBack: true }));
    expect(view.line).not.toBe(refundLineFor("manual_pending"));
  });

  it("does the same for every state whose sentence says the money is not back", () => {
    for (const refundStatus of ["pending", "manual", "manual_pending", "unverified", "failed"]) {
      const view = refundViewOf({ ...settledInFull, refundStatus });
      expect([refundStatus, view.kind]).toEqual([refundStatus, "settled"]);
    }
  });

  it("leaves a chargeback to the bank's own sentence", () => {
    // A disputed row is not our refund being late: the buyer's bank has taken the
    // payment back, and the refunded sentence would promise a payout on top of it.
    const view = refundViewOf({ ...settledInFull, refundStatus: "disputed" });
    expect(view.kind).toBe("status");
    if (view.kind !== "status") throw new Error("unreachable");
    expect(view.line).toBe(refundLineFor("disputed"));
  });
});

describe("the rows this must stay silent on", () => {
  it("says nothing about money on a cash order, whatever the figure says", () => {
    const cod = { paymentMethod: "Cash on Delivery", status: "Cancelled", total: 500 };
    expect(refundViewOf({ ...cod, refundSettledMinor: 50000, refundStatus: "manual_pending" })).toEqual({
      kind: "silent",
    });
    expect(refundWordsFor({ ...cod, refundSettledMinor: 50000 })).toBeNull();
  });

  it("says nothing when the total is missing, because 'all of it' is unstated", () => {
    expect(refundViewOf({ ...settledInFull, total: null })).toEqual({ kind: "silent" });
  });

  it("says nothing when the figure is zero", () => {
    expect(refundViewOf({ ...card, refundSettledMinor: 0 })).toEqual({ kind: "silent" });
  });

  it("still prints a case's refusal on a cash order", () => {
    // A refusal is a decision about the money, not a sentence about money moving, so
    // the cash guard must not reach it: the lists printed "No refund" for this row
    // before the resolver existed, and a decision worth printing does not stop being
    // worth printing because the order was paid at the door.
    const cashRefused = {
      paymentMethod: "Cash on Delivery",
      status: "Cancelled",
      refundStatus: "manual",
      caseDecision: { outcome: "no_refund", decidedAt: "2026-12-02T10:00:00Z" },
    };
    const view = refundViewOf(cashRefused);
    expect(view.kind).toBe("refused");
    expect(refundWordsFor(cashRefused)).toBe("No refund");
  });
});

describe("the rest of the chain is unchanged", () => {
  it("still describes a partial refund as a part of the total", () => {
    const view = refundViewOf({ ...card, refundSettledMinor: 15000 });
    expect(view.kind).toBe("partial");
    if (view.kind !== "partial") throw new Error("unreachable");
    expect(view.amount).toBe(150);
    expect(view.label).toBe(partialRefundLabel);
    expect(refundWordsFor({ ...card, refundSettledMinor: 15000 })).toBe(partialRefundLabel);
  });

  it("still lets a refunded status own the sentence", () => {
    const view = refundViewOf({ ...settledInFull, refundStatus: "refunded" });
    expect(view.kind).toBe("status");
  });

  it("keeps the failure caveat under a line that says something else", () => {
    // Pinned on the page since the caveat existed: a pending row whose automatic
    // refund also failed says both things, and the resolver now decides that too.
    const view = refundViewOf({ ...card, refundStatus: "pending", refundFailed: true });
    expect(view.kind).toBe("status");
    expect(refundCaveatOf(view)).toBe(refundLineFor("failed"));
  });

  it("drops the caveat when the money already came back", () => {
    // The failure sentence says nothing has come back on the payment method; on a row
    // whose settled figure is the whole order that would be false.
    const view = refundViewOf({ ...settledInFull, refundFailed: true });
    expect(refundCaveatOf(view)).toBeNull();
  });

  it("does not let a settled figure make a cash order's status readable", () => {
    // The cash guard runs before every arm, so the status a cancel path writes for a
    // cash order stays unreadable here even with money recorded on the row.
    expect(refundStatusOf({ ...card, refundStatus: "manual" })).toBe("manual");
    expect(refundStatusOf({ paymentMethod: "Cash on Delivery", refundStatus: "manual" })).toBeNull();
  });
});

import { refundedCardSentence } from "../../packages/utils/refund-copy";
import {
  caseRefusedLabel,
  caseRefusedLine,
  caseRefusedRefund,
  refundFailedLine,
  refundLabel,
  refundLine,
  refundStatusOf,
  refundViewOf,
  refundWordsFor,
} from "../../apps/user-ui/src/shared/refund-status";

const card = { paymentMethod: "Credit Card", status: "Cancelled" };

describe("refundStatusOf", () => {
  it("shows each of the three states the server records", () => {
    expect(refundStatusOf({ ...card, refundStatus: "refunded" })).toBe("refunded");
    expect(refundStatusOf({ ...card, refundStatus: "pending" })).toBe("pending");
    expect(refundStatusOf({ ...card, refundStatus: "manual" })).toBe("manual");
  });

  it("says nothing about a cash on delivery order, even when the row says manual", () => {
    // The dispute cancel path records refundStatus "manual" for a cash order
    // because the cash sits with the seller. Nothing was paid online, so a
    // refund line would be about money the buyer never sent.
    expect(refundStatusOf({ paymentMethod: "Cash on Delivery", status: "Cancelled", refundStatus: "manual" })).toBe(null);
    expect(refundStatusOf({ paymentMethod: "COD", status: "Cancelled", refundStatus: "manual" })).toBe(null);
    expect(refundStatusOf({ paymentMethod: "cash-on-delivery", status: "Cancelled", refundStatus: "pending" })).toBe(null);
  });

  it("shows the refund on a paid order, because a dashboard refund leaves it Paid", () => {
    // A refund made in Stripe sets refundStatus and never touches status, so
    // gating this on Cancelled hid the buyer's own refund from them.
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Paid", refundStatus: "refunded" })).toBe("refunded");
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Paid", refundStatus: "pending" })).toBe("pending");
  });

  it("says nothing when there is no refund recorded", () => {
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Pending", refundStatus: null })).toBe(null);
    expect(refundStatusOf({ paymentMethod: "Credit Card", status: "Paid", refundStatus: null })).toBe(null);
  });

  it("says nothing when the row carries no state it understands", () => {
    expect(refundStatusOf({ ...card, refundStatus: null })).toBe(null);
    // "skipped" is the reconciliation job's own outcome for a row another runner
    // already took: a buyer is never told about it, so it must stay unknown here.
    expect(refundStatusOf({ ...card, refundStatus: "skipped" })).toBe(null);
    expect(refundStatusOf({ ...card, refundStatus: "something-new" })).toBe(null);
  });

  it("shows every state the server records, not the three this module used to list", () => {
    // A failed refund, a hand payout and a chargeback in flight each read as a
    // paid order with no refund line at all while only three states were known.
    expect(refundStatusOf({ ...card, refundStatus: "manual_pending" })).toBe("manual_pending");
    expect(refundStatusOf({ ...card, refundStatus: "manual_settled" })).toBe("manual_settled");
    expect(refundStatusOf({ ...card, refundStatus: "failed" })).toBe("failed");
    expect(refundStatusOf({ ...card, refundStatus: "disputed" })).toBe("disputed");
  });
});

describe("the buyer-facing words", () => {
  it("never tells a buyer their money is on its way while it is still pending", () => {
    // The whole sentence, not fragments: the buyer's page and the case page both
    // print this string after "Money back:", so a reworded fragment has to fail
    // here rather than reach two surfaces at once.
    expect(refundLine("pending")).toBe(
      "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
    );
    const line = refundLine("pending").toLowerCase();
    // The old sentence said the provider had the refund and put a day on the
    // escalation. Both are asserted absent, so restoring either one reds this test.
    expect(line).not.toContain("payment provider");
    expect(line).not.toContain("within a day");
    expect(line).not.toContain("has it");
    expect(line).not.toContain("settl");
    expect(line).not.toContain("clears");
    expect(line).not.toContain("has been refunded");
    expect(line).not.toContain("money is back");
    expect(line).not.toContain("on its way");
  });

  it("gives the refunded wait in business days, not a vague few days", () => {
    const line = refundLine("refunded").toLowerCase();
    // The wait, not the end state. This used to assert the word "issued", which was the
    // sentence claiming a completion the page cannot see; the row this cut answers is that
    // the refund is being processed and the amount appears once the provider completes it.
    expect(line).toContain("being processed");
    expect(line).toContain("5 to 10 business days");
    expect(line).not.toContain("a few days");
    // And not the completed claim, in any of the shapes it has been written in.
    expect(line).not.toContain("has been issued");
    expect(line).not.toContain("was refunded");
  });

  it("says the manual refund is still owed and names no payment channel", () => {
    expect(refundLine("manual")).toBe(
      "The automatic refund did not go through. It is still owed, and our team pays these back by hand.",
    );
  });

  it("gives each state a distinct label for the list", () => {
    const labels = ["refunded", "pending", "manual"].map((s) => refundLabel(s as any));
    expect(new Set(labels).size).toBe(3);
    expect(labels).toEqual(["Refund issued", "Refund pending", "Refund by hand"]);
  });

  it("labels manual refunds as by hand, while unknown states still need review", () => {
    expect(refundLabel("manual")).toBe("Refund by hand");
    expect(refundLabel("unknown-state" as any)).toBe("Refund needs review");
  });

  it("starts every line as a sentence that stands after the Refund: label", () => {
    for (const s of ["refunded", "pending", "manual"] as const) {
      const line = refundLine(s);
      expect(/^[A-Z]/.test(line)).toBe(true);
      expect(line.endsWith(".")).toBe(true);
    }
  });

  // The case is the absence now, not the wording. "Handed back to you in cash, so there is nothing
  // to wait for on a statement" claimed a rail the record does not hold: `refundMethod` is derived
  // as `handPaid ? "cash" : "card"`, so "cash" means a person paid it, and the settle route stores a
  // free-text reference and no field for cash, bank or wallet. A transfer is a hand payout too, and
  // a transfer appears on the statement of the account it reached. So no rail word may appear here.
  it("names no rail for a hand payout, because the record does not hold one", () => {
    const cash = refundLine("refunded", "cash");
    expect(cash).toBe(
      "The money has been paid back to you by our team rather than through your payment method.",
    );
    expect(cash.toLowerCase()).not.toContain("cash");
    expect(cash.toLowerCase()).not.toContain("statement");
    expect(cash).not.toContain("5 to 10 business days");
    expect(cash).not.toContain("statement, depending on your bank");
  });

  it("keeps the card sentence byte for byte for a card refund", () => {
    // Read from the module rather than retyped: a spec that writes the sentence out again is a
    // second copy of it, and the next change to the words leaves this asserting yesterday's.
    const card = refundedCardSentence();
    // Absent and "card" both mean the card wording: every row written before the
    // method existed carries no method at all.
    expect(refundLine("refunded", "card")).toBe(card);
    expect(refundLine("refunded")).toBe(card);
    expect(refundLine("refunded", null)).toBe(card);
  });

  it("gives each state added for row 538 its own sentence", () => {
    const lines = (["manual_pending", "manual_settled", "failed", "disputed"] as const).map((s) =>
      refundLine(s),
    );
    for (const line of lines) {
      expect(/^[A-Z]/.test(line)).toBe(true);
      expect(line.endsWith(".")).toBe(true);
    }
    // Four states, four sentences: falling through to one shared sentence is what
    // made them indistinguishable from "needs review" in the first place.
    expect(new Set(lines).size).toBe(4);
  });

  it("says the money is still owed while a hand refund waits, and does not send the buyer to a statement", () => {
    const line = refundLine("manual_pending").toLowerCase();
    expect(line).toContain("still owed");
    expect(line).toContain("by hand");
    // No rail clause at all. The record cannot say whether the hand-back was cash or a transfer, so
    // every rail clause is false for some buyer in this state: "on a statement" for a transfer,
    // "on your card" for the cash-on-delivery buyers this state is mostly reached by. The case pins
    // the absence, so a clause that comes back reds here rather than shipping.
    expect(line).not.toContain("statement");
    expect(line).not.toContain("card");
    expect(line).not.toContain("5 to 10 business days");
  });

  // The fold, not the copy module. refundViewOf:713 answers refundLine(status, refundMethodOf(order)),
  // and that is the line the order page renders when the fold carries no money fact - an older row,
  // or a writer that set the column without the event. A card order whose column reads
  // manual_pending reaches it, so this is a live path and a card-specific arm here would print to a
  // real screen. Asserting through refundLineFor instead would pass whatever the caller does with
  // the method, which is how the arm went unnoticed.
  it("folds a card order whose column says manual_pending to the hand sentence, with no money fact", () => {
    const view = refundViewOf({
      paymentMethod: "Credit Card",
      status: "Cancelled",
      refundStatus: "manual_pending",
      state: null,
    } as any);
    expect(view.kind).toBe("status");
    const line = (view as any).line as string;
    expect(line).toContain("The money is still owed to you.");
    expect(line).toContain("Our team pays these back by hand rather than through your payment method.");
    // Two separate claims: the hand sentence is the line, and it names no rail.
    expect(line).not.toContain("statement");
    expect(line).not.toContain("your card");
  });

  it("says a hand payout was made, and names no rail for it", () => {
    const line = refundLine("manual_settled").toLowerCase();
    expect(line).toContain("paid back by our team");
    // Same reason as the cash arm above: "so there is nothing to wait for on a statement" is false
    // for a transfer, which does show on the statement of the account it reached.
    expect(line).not.toContain("statement");
    expect(line).not.toContain("cash");
    expect(line).not.toContain("5 to 10 business days");
  });

  // One case over every sentence this module writes about money a person paid back, so a rail word
  // coming back in any of them reds here and not only in the arm it was edited into. The record
  // cannot say whether a hand payout was cash or a transfer, so no sentence about one may name a
  // statement, a card, or cash.
  it("names no rail in any sentence about a hand payout", () => {
    const hand = [
      refundLine("refunded", "cash"),
      refundLine("manual"),
      refundLine("manual_pending"),
      refundLine("manual_settled"),
    ]
      .join(" ")
      .toLowerCase();
    expect(hand).not.toContain("statement");
    expect(hand).not.toContain("in cash");
    expect(hand).not.toContain("your card");
  });

  it("never promises a refund on a chargeback, because the bank is taking the money back", () => {
    const line = refundLine("disputed").toLowerCase();
    expect(line).toContain("chargeback");
    expect(line).toContain("bank");
    // The exact sentence that shipped over a refusal tonight. It must not come back.
    expect(line).not.toContain("you will still be refunded");
    expect(line).not.toContain("still be refunded");
    expect(line).not.toContain("5 to 10 business days");
    expect(line).not.toContain("nothing to wait for on a statement");
    expect(refundLabel("disputed")).not.toMatch(/refund/i);
  });

  it("uses by-hand labels for manual states and keeps the other state labels", () => {
    const states = [
      "refunded",
      "pending",
      "manual",
      "manual_pending",
      "manual_settled",
      "failed",
      "disputed",
    ] as const;
    const labels = states.map((s) => refundLabel(s));
    expect(labels).toEqual([
      "Refund issued",
      "Refund pending",
      "Refund by hand",
      "Refund by hand",
      "Refund paid by hand",
      "Refund failed",
      "Payment disputed",
    ]);
  });

  it("says the automatic refund failed, and says it only when it did", () => {
    // The order can still read Paid with no refund status at all, so this line is
    // the only thing on the page that can carry the failure.
    const line = refundFailedLine({ refundFailed: true });
    expect(line).toBe(
      "The automatic refund did not go through. Our team has it and will settle it with you directly; nothing has come back on your payment method yet.",
    );
    expect(line).not.toContain("5 to 10 business days");
    expect(refundFailedLine({ refundFailed: false })).toBeNull();
    expect(refundFailedLine({})).toBeNull();
    expect(refundFailedLine({ refundStatus: "refunded" })).toBeNull();
  });
});

describe("a case that decided no refund", () => {
  const decided = { outcome: "no_refund", decidedAt: "2026-12-03T10:00:00.000Z" };

  it("wins over whatever refund status the order still carries", () => {
    // The decision writes nothing on the order, and the statuses below are written
    // by other paths that know nothing about it. Read off the order alone, the
    // page promised a refund the decision had already refused.
    for (const refundStatus of ["refunded", "pending", "manual", "manual_pending"]) {
      expect(refundStatusOf({ ...card, refundStatus, caseDecision: decided })).toBe(null);
      expect(caseRefusedLine({ ...card, refundStatus, caseDecision: decided })).toBe(
        "Your case was reviewed and no refund is due on this order."
      );
      expect(caseRefusedLabel({ ...card, refundStatus, caseDecision: decided })).toBe("No refund");
    }
  });

  it("leaves every other outcome alone, including a replacement", () => {
    for (const outcome of ["full_refund", "partial_refund", "replacement", null, undefined]) {
      expect(refundStatusOf({ ...card, refundStatus: "manual", caseDecision: { outcome } })).toBe("manual");
      expect(caseRefusedLine({ ...card, caseDecision: { outcome } })).toBe(null);
      expect(caseRefusedRefund({ ...card, caseDecision: { outcome } })).toBe(false);
    }
    // No case at all is not a refusal.
    expect(refundStatusOf({ ...card, refundStatus: "manual" })).toBe("manual");
    expect(caseRefusedLine({ ...card })).toBe(null);
  });
});

// One function decides the words a list prints about an order's money. The orders
// table and the profile card both read it, because each deciding for itself is how
// the card came to show a refunded, delivered order as delivered with no refund
// word at all, beside a table that said "Refund issued".
describe("refundWordsFor", () => {
  it("prints the label of whatever state the order records", () => {
    // The label is the record's word whatever the figure says: the column means the provider
    // paid it out. The sentence beside it is where the amount question is answered.
    expect(refundWordsFor({ ...card, refundStatus: "refunded" })).toBe("Refund issued");
    expect(refundWordsFor({ ...card, refundStatus: "pending" })).toBe("Refund pending");
    expect(refundWordsFor({ ...card, refundStatus: "manual" })).toBe("Refund by hand");
    expect(refundWordsFor({ ...card, refundStatus: "manual_pending" })).toBe("Refund by hand");
    expect(refundWordsFor({ ...card, refundStatus: "manual_settled" })).toBe("Refund paid by hand");
    expect(refundWordsFor({ ...card, refundStatus: "failed" })).toBe("Refund failed");
    expect(refundWordsFor({ ...card, refundStatus: "disputed" })).toBe("Payment disputed");
  });

  it("reads the failed flag a case writes when the order records no status", () => {
    // A case's automatic refund can fail while the order still reads Paid with no
    // refundStatus at all; the flag is the only thing on the payload that says so.
    expect(refundWordsFor({ ...card, refundFailed: true })).toBe("Refund failed");
    expect(refundWordsFor({ ...card, refundFailed: false })).toBe(null);
  });

  it("lets the case's refusal win over the status the row still carries", () => {
    expect(
      refundWordsFor({
        ...card,
        refundStatus: "refunded",
        caseDecision: { outcome: "no_refund" },
      }),
    ).toBe("No refund");
  });

  it("says nothing for a cash order, or an order with no refund on it", () => {
    expect(refundWordsFor({ paymentMethod: "Cash on delivery", refundStatus: "manual" })).toBe(null);
    expect(refundWordsFor({ ...card, refundStatus: null })).toBe(null);
    expect(refundWordsFor({ ...card })).toBe(null);
  });
});

// Precedence: when the payload carries a folded money state, that is the answer, and
// the column is what it is - a projection other writers also set. The page's gate keeps
// the column line off the screen when the fold has a money fact; this keeps the reader
// itself from answering with the column when both are present.
describe("the folded money state wins over the column", () => {
  const card = { status: "Cancelled", paymentMethod: "Credit Card", refundMethod: "card" as const };

  it("reads the log when the column says something else", () => {
    expect(
      refundStatusOf({ ...card, refundStatus: "manual", state: { moneyState: "refund_pending" } })
    ).toBe("pending");
  });

  it("still reads the column when the log has no money state", () => {
    expect(refundStatusOf({ ...card, refundStatus: "manual", state: { moneyState: "paid" } })).toBe(
      "manual"
    );
    expect(refundStatusOf({ ...card, refundStatus: "manual", state: null })).toBe("manual");
  });

  it("reads every money state that has a buyer sentence, and falls through for the rest", () => {
    // The table is keyed on MoneyFactState now, so a key that is not a money state does not
    // compile. This is the other direction, which the type cannot catch: a money state that
    // has a sentence and is missing from the table falls silently through to the column, and
    // the buyer reads the column's word on a row whose log says something else. Each pair
    // below is one member, with the column saying something different on purpose.
    const WITH_A_SENTENCE = [
      ["refund_pending", "pending"],
      ["refunded", "refunded"],
      ["refund_manual", "manual"],
      ["refund_unverified", "unverified"],
      ["disputed", "disputed"],
    ] as const;
    for (const [moneyState, expected] of WITH_A_SENTENCE) {
      expect([
        moneyState,
        refundStatusOf({ ...card, refundStatus: "manual", state: { moneyState } }),
      ]).toEqual([moneyState, expected]);
    }
    // The two that deliberately do not: a partial's sentence needs both amounts, and "paid"
    // is not a money fact to voice at all.
    expect(
      refundStatusOf({ ...card, refundStatus: "manual", state: { moneyState: "partly_refunded" } }),
    ).toBe("manual");
    expect(refundStatusOf({ ...card, refundStatus: "manual", state: { moneyState: "paid" } })).toBe(
      "manual",
    );
  });

  it("falls through for a partial, whose sentence needs both amounts and is built elsewhere", () => {
    expect(
      refundStatusOf({ ...card, refundStatus: "pending", state: { moneyState: "partly_refunded" } })
    ).toBe("pending");
  });
});

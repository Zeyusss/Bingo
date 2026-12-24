import { readFileSync } from "fs";
import { join } from "path";
import {
  HAND_PAYOUT_ARMS,
  HAND_PAYOUT_SENTENCES,
  HAND_REFUND_OWED_SENTENCE,
  HAND_REFUND_SETTLED_SENTENCE,
  REFUND_STATES,
  refundedCardSentence,
} from "../../packages/utils/refund-copy";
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

// Every sentence `refundLineFor` may return, by name. Adding an arm means adding a name here, which is
// where someone decides whether the new sentence describes money a person paid back - the decision the
// membership guard cannot make for a sentence it has never seen.
// The names a return statement mentions that are not sentences. Declared rather than written into the
// filter, because a filter that can grow silently is a way to make the case above pass without naming
// the sentence it caught: the next arm that reds it could add its own name here instead of to the list
// above, and that looks exactly like a fix. The case below pins these three.
const NON_SENTENCE_NAMES = ["facts", "moneyBack", "true"] as const;

const REFUND_LINE_SENTENCES = [
  "HAND_REFUND_SETTLED_SENTENCE",
  "HAND_REFUND_OWED_SENTENCE",
  "HAND_REFUND_OWED_AFTER_REFUSAL_BY_PERSON_SENTENCE",
  // The derived state's sentence. Declared here because this guard is about `refundLineFor`'s arms,
  // and this arm returns a named constant like every other one.
  "HAND_REFUND_OWED_AFTER_PROVIDER_REFUSAL_SENTENCE",
  "REFUND_PENDING_SENTENCE",
  "REFUND_UNVERIFIED_SENTENCE",
  "REFUND_DISPUTED_SENTENCE",
  "refundedSettledSentence",
  "refundedCardSentence",
] as const;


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

  // Re-pinned 16 Dec. The old sentence opened "The automatic refund did not go through", which is
  // false on both writers that reach `manual`: a cash-on-delivery dispute, where there is no card
  // payment to reverse, and a row the sweep cannot watch, whether or not an attempt failed. It said
  // the money is owed and a person pays it, and that is what it says now.
  it("says the manual refund is owed and a person pays it, without claiming a failed attempt", () => {
    expect(refundLine("manual")).toBe(HAND_REFUND_OWED_SENTENCE);
    expect(refundLine("manual")).not.toContain("did not go through");
    expect(refundLine("manual")).not.toContain("automatic");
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

  it("does not promise a statement for cash handed over", () => {
    const cash = refundLine("refunded", "cash");
    // Read from the module rather than retyped, like the card sentence below: the words live in one
    // place and a spec that writes them out again asserts yesterday's.
    expect(cash).toBe(HAND_REFUND_SETTLED_SENTENCE);
    expect(cash).not.toContain("5 to 10 business days");
    expect(cash).not.toContain("statement, depending on your bank");
    // And no rail: `refundMethod` is derived from the payout row, not from what the buyer was
    // handed, so this arm fires for a card order the team paid back by transfer as well.
    expect(cash).not.toContain("in cash");
    expect(cash).not.toContain("statement");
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

  it("says a hand payout was made, rather than leaving the buyer watching a statement", () => {
    const line = refundLine("manual_settled").toLowerCase();
    expect(line).toContain("paid back by our team");
    expect(line).not.toContain("5 to 10 business days");
    // The statement clause this case used to require is the one #1904 removed from the owed
    // sentence: a transfer appears on the statement of the account it reached, and the record
    // cannot say whether the hand-back was cash or a transfer. The case pins the absence so the
    // clause cannot come back on this arm alone.
    expect(line).not.toContain("statement");
    expect(line).not.toContain("in cash");
    expect(line).toBe(HAND_REFUND_SETTLED_SENTENCE.toLowerCase());
  });

  // One guard over the arms of refund-copy.ts that describe a hand payout - `manual`,
  // `manual_pending`, `refunded`/cash and `manual_settled` - beside the arm-by-arm pins above. Each
  // arm is covered where it lives; this case is here so a rail word arriving in any of them reds in
  // one place rather than only in the arm somebody edited. What makes an arm part of the set is the
  // two cases below this one: they classify the module's arms from its own states and sentences, so a
  // new hand arm reds there until it is named in the list this case reads.
  // It does not reach this module's notification sentences (`buyer-refund-copy.ts`), which are
  // covered by their own specs: putting "handed back to you in cash" back into the agreed arm leaves
  // this file green and reds two cases across cash-refund-copy, hand-refund-settled-sentence,
  // case-decision and cancel-order. The guard is a second line here, not the only one.
  //
  // The two tenses are deliberate and are asserted here so a tidy-up cannot flatten them: "has been
  // paid back" is a fact about a payout that happened, and "pays these back by hand" is a fact about
  // how a payout travels. They are two facts, not two spellings of one.
  it("names no rail in any sentence about a hand payout, and keeps the two tenses apart", () => {
    // The set comes from the declared list rather than from four literal calls, so an arm added to
    // the list is guarded without a second edit here.
    // Membership, not a list of forbidden words. A blacklist is one synonym behind - "your bank or
    // wallet", "your provider", "business days", "five working days" - and this guard's own first
    // version was walked past by a sentence reading "it will appear in your bank within 5 to 10
    // business days". The sentence either is one of the module's declared hand sentences or it is a
    // different sentence, which is the moment someone has to write it down and decide.
    const armLines = [
      ...HAND_PAYOUT_ARMS.states.map((state) => refundLine(state as any)),
      refundLine("refunded", HAND_PAYOUT_ARMS.refundedWithMethod),
    ];
    for (const line of armLines) expect(HAND_PAYOUT_SENTENCES).toContain(line);
    // The owed sentences say how a payout travels; the settled ones say that it happened.
    const owed = [refundLine("manual"), refundLine("manual_pending")];
    const settled = [refundLine("refunded", "cash"), refundLine("manual_settled")];
    for (const line of owed) expect(line).toContain("pays these back by hand");
    for (const line of settled) expect(line.toLowerCase()).toContain("paid back");
    for (const line of owed) expect(line.toLowerCase()).not.toContain("has been paid back");
  });

  // The guard above is a list of four literal calls, so by itself it cannot see an arm added later -
  // it would sit beside the list, never named, and a reader who trusted the comment would skip adding
  // it. This case closes that: it classifies every arm from the module's own states and sentences, so
  // a new arm either joins the guard's list or reds here.
  it("classifies every arm of refundLineFor, so a new one cannot sit outside the guard", () => {
    // A hand-payout sentence is one that describes money a person pays back. Classified from the
    // module's own output rather than from a second list of names, so a new arm is judged by what it
    // says rather than by whether someone remembered to register it.
    // Membership again, so the classifier and the guard are the same question: a state is a hand arm
    // when its sentence is one the module declares as a hand sentence. A phrase test would miss an
    // arm whose sentence uses none of the phrases, leaving it unclassified and therefore unguarded.
    const handish = REFUND_STATES.filter((s) => HAND_PAYOUT_SENTENCES.includes(refundLine(s)));
    expect([...handish].sort()).toEqual([...HAND_PAYOUT_ARMS.states].sort());
    // And the method arm is the fourth member: `refunded` with a hand payout is a hand sentence
    // while `refunded` alone is the card one, so the state alone does not classify it.
    expect(HAND_PAYOUT_SENTENCES.includes(refundLine("refunded"))).toBe(false);
    expect(HAND_PAYOUT_SENTENCES.includes(refundLine("refunded", "cash"))).toBe(true);
  });

  // The residual both reviewers named on #1908, and the money reviewer's shape for it.
  //
  // The cases above classify an arm by the sentence it returns, which is a fact about the sentence
  // and not about the arm: a new state returning a brand-new hand sentence is a sentence the declared
  // set cannot name, so it is neither a member nor a mismatch, and it sits outside every guard. This
  // case closes that by requiring the names themselves. Every `return <NAME>;` inside `refundLineFor`
  // has to be in the declared list below, so adding an arm means naming its sentence here, and naming
  // it is the same moment as deciding whether it is a hand sentence or a card one.
  it("names every sentence refundLineFor can return, so a new arm has to be declared", () => {
    const source = readFileSync(join(__dirname, "../../packages/utils/refund-copy.ts"), "utf8");
    const start = source.indexOf("export const refundLineFor");
    const body = source.slice(start, source.indexOf("\n};", start));
    // Every name a return statement mentions, in both spellings: a constant, and a builder called
    // with no arguments. A ternary names two, and both belong to the set - the card arm and the
    // settled one are different sentences from one statement.
    const returned = [...body.matchAll(/return ([^;]+);/g)].flatMap((m) =>
      [...m[1].matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)]
        .map((n) => n[1])
        .filter((name) => !NON_SENTENCE_NAMES.includes(name as any))
    );
    expect([...new Set(returned)].sort()).toEqual([...REFUND_LINE_SENTENCES].sort());
  });

  // The filter the scan uses, pinned. Without this, the way out of a red is to widen the filter rather
  // than to name the sentence, and the case above would go green having learned nothing.
  it("filters exactly the three names that are not sentences, and nothing else", () => {
    expect([...NON_SENTENCE_NAMES].sort()).toEqual(["facts", "moneyBack", "true"]);
  });

  it("has no arm in refundLineFor for a state outside the declared set", () => {
    // The source, because a state arm that returns a card sentence would pass the case above and
    // still be an arm nobody classified. Every `state === "..."` inside the function has to be one of
    // REFUND_STATES, and the only method arm may be the hand one.
    const source = readFileSync(
      join(__dirname, "../../packages/utils/refund-copy.ts"),
      "utf8",
    );
    const start = source.indexOf("export const refundLineFor");
    const body = source.slice(start, source.indexOf("\n};", start));
    const states = [...body.matchAll(/state === "([a-z_]+)"/g)].map((m) => m[1]);
    const methods = [...body.matchAll(/method === "([a-z_]+)"/g)].map((m) => m[1]);
    // `manual_refused` is a state `refundLineFor` answers that no row holds: `refundStatusOf`
    // derives it from `manual` plus the provider's refusal stamp. It is named here rather than
    // added to REFUND_STATES, because that list is what the money-screen walkers render as rows,
    // and no server sends this one. A derived state in the row list would make those walkers build
    // a payload that cannot exist.
    const DERIVED_STATES = ["manual_refused"] as const;
    for (const state of states) expect([...REFUND_STATES, ...DERIVED_STATES]).toContain(state as any);
    expect([...new Set(methods)]).toEqual(["cash"]);
    // And no arm returns an inline sentence: every one is a named constant, which is what makes the
    // membership test total. A new hand sentence written straight into an arm would be a string the
    // declared set cannot name, so it would sit outside both the guard and the classifier.
    const inlineReturns = [...body.matchAll(/return\s+["'`]/g)];
    expect(inlineReturns).toEqual([]);
    // The one method arm is a hand arm, and what it returns has to be a declared hand sentence -
    // otherwise `failed` with a method, or any state with a method, could return a rail sentence
    // through a branch no state-keyed case ever asks about.
    const methodChecks = [...body.matchAll(/method === "[a-z]+"/g)];
    expect(methodChecks.length).toBe(1);
    // What that one method arm returns, read from the source: the first `return <NAME>;` after it.
    const afterMethod = body.slice(body.indexOf(methodChecks[0][0]));
    const returned = afterMethod.match(/return ([A-Z_]+);/);
    expect(returned).not.toBeNull();
    const declared: Record<string, string> = {
      HAND_REFUND_SETTLED_SENTENCE,
    };
    expect(HAND_PAYOUT_SENTENCES).toContain(declared[returned![1]]);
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
      "The automatic refund did not go through. Nothing has come back on your payment method yet, and a person on our team has to send this refund by hand. If you need to reach us about it, use the contact page.",
    );
    expect(line).not.toContain("5 to 10 business days");
    // The sentence promised contact it could not keep: "our team has it and will settle it with you
    // directly" told the buyer to expect a call, and nothing in the product contacts a buyer about a
    // hand refund. It names the one route that does reach a person instead, and promises nothing
    // about when (todo-01MAJZT8NF3C34SKGTZ0WK5Y9Y).
    expect(line).not.toMatch(/settle it with you|be in touch|we will contact you|call you/i);
    expect(line).toContain("contact page");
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

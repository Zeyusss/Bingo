// Where a status becomes a word, the column is read once.
//
// `caseStateWords` tests membership in REFUND_STATES against the raw string, and two of its three
// callers pass a row value rather than a literal. `casePanelRefundWord` trimmed to decide and then
// handed the untrimmed value on, so a padded `refunded` was compared as one string and printed as
// another: not in the list, so the cell printed the column's own trailing-space echo instead of the
// label, and a value outside the vocabulary kept its padding in the words it fell back to.
import { casePanelRefundWord, caseStateWords } from "../../apps/admin-ui/src/utils/order-refund-state";
import { refundLabelFor } from "@packages/utils/refund-copy";

describe("a padded status reaching the panel's vocabulary", () => {
  it("names a padded state instead of echoing the column", () => {
    expect(caseStateWords("refunded ")).toBe(refundLabelFor("refunded"));
  });

  it("names the canonical state the same way, so the reading did not move the label", () => {
    expect(caseStateWords("refunded")).toBe(refundLabelFor("refunded"));
  });

  // A fallback test rather than evidence about a screen: the module's own header says no case row
  // carries `partially_refunded`, so this pins what the fallback does with a value outside the
  // vocabulary, not what any cell shows today.
  it("keeps the enum's words for a value outside the vocabulary, without the padding", () => {
    expect(caseStateWords("partially_refunded ")).toBe("Partially refunded");
  });

  // Not "no refund": a whitespace-only column is a value nobody could parse, and calling it absent
  // makes a claim about the world out of a read that failed. The house's words for that are a
  // statement that the value could not be read.
  it("says the state could not be read for a whitespace-only column, not that there is no refund", () => {
    expect(caseStateWords("   ")).toBe("Refund state unreadable");
  });

  // And the other half of the split: absent is the ordinary state of an order that has no refund -
  // checkout writes `refundStatus: null` on every order it creates - so a read that found nothing
  // says "no refund" rather than telling an admin a read failed.
  it("keeps no refund for an absent column", () => {
    expect(caseStateWords(null)).toBe("no refund");
    expect(caseStateWords(undefined)).toBe("no refund");
    expect(caseStateWords("")).toBe("no refund");
  });

  // The panel's reader is an admin reading about someone else's order, so the buyer's second person
  // is the wrong voice: `refundLabelFor("unverified")` says "Checking your refund", and the seller's
  // payments table already uses "Refund not confirmed" for this state and this reason.
  it("does not hand an admin the buyer's second person for an unverified refund", () => {
    expect(caseStateWords("unverified")).toBe("Refund not confirmed");
    expect(caseStateWords(" unverified ")).toBe("Refund not confirmed");
    expect(refundLabelFor("unverified")).not.toBe(caseStateWords("unverified"));
  });
});

describe("the panel's word, which is the function the screen calls", () => {
  // The function the cell calls is the one that matters: `caseStateWords("   ")` answering
  // "Refund state unreadable" is worth nothing if the panel trims to "" first and prints "no
  // refund". This case exists because that disagreement survived a head.
  it("says the state could not be read for a whitespace-only column", () => {
    expect(casePanelRefundWord("   ", undefined)).toBe("Refund state unreadable");
  });

  it("still says no refund for an absent column", () => {
    expect(casePanelRefundWord(null, undefined)).toBe("no refund");
    expect(casePanelRefundWord("", undefined)).toBe("no refund");
  });
});

describe("the panel's word for a case whose status carries padding", () => {
  it("prints the label the canonical row prints", () => {
    expect(casePanelRefundWord("refunded ", undefined)).toBe(refundLabelFor("refunded"));
  });

  it("decides the settled arm on the same string it prints", () => {
    expect(casePanelRefundWord("manual_settled ", false)).toBe(casePanelRefundWord("manual_settled", false));
  });
});

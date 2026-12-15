/**
 * @jest-environment jsdom
 */
// The seller's order row prints the buyer-update sentence unbounded, and the split that keeps the
// deadline out of the body is what has to stay true now that nothing bounds it.
//
// The history matters, because it is why the split exists and why the clamp does not. A clamp was
// tried once over the whole sentence and cut the timing off it: these sentences end by naming how
// long a bank takes, -webkit-line-clamp cuts by character, and the window came out as "5 to 10
// business". The split fixed that by moving the clause naming the window out of the body and onto
// its own line, and the two parts concatenate to exactly the sentence the buyer was told. The clamp
// itself was then removed: it lived in the status cell, the cell is 84px at 1024 and 155px at 1280
// holding the label alone (and the sentence needs 785), and the sentence now prints on the row's own
// band at the table's full width. So this file asserts the absence of any clamp token - a clamp
// coming back would be a decision, not a tidy-up - and keeps every property the split guarantees.
//
// The byte-identity case walks every sentence the copy module can produce rather than one example:
// splitting a sentence into parts is exactly the change that drops a comma or a space quietly, and a
// single sample would not notice.
//
// jsdom does not lay out, so this holds the structure that produces the pixels rather than the
// pixels: which element carries the body, what text it may carry, and that the window is a sibling
// of it rather than inside it.
//
// The last case is the invariant the split's safety rests on: no body carries a figure. It is not a
// property of any bound - there is none - but of the copy: the digits in the card and settled
// sentences sit in the window, not in the body, so a body that is split off never holds an amount
// that could be separated from the words explaining it. Nothing in the code stops a future sentence
// from carrying both a figure and a window, so it is pinned here.
import { render, screen } from "@testing-library/react";
import { HeadlineSentences } from "apps/seller-ui/src/shared/components/order-headline-sentences";
import * as refundCopy from "@packages/utils/refund-copy";
import {
  REFUND_STATES,
  REFUND_WAITING_TIME,
  joinRefundSentence,
  partialRefundNote,
  CHARGEBACK_LOST_LINE,
  refundedCardSentence,
  refundedSettledSentence,
  splitRefundSentence,
} from "@packages/utils/refund-copy";
import { orderHeadlineForScreen } from "@packages/utils/order-headline";
import { DELIVERY_STATUSES } from "@packages/utils/delivery-status";
import { deriveOrderState } from "@packages/utils/order-state";

// Tokens, not substrings: a class list read as a string has fooled this tree before.
const tokens = (element: Element) => String(element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

// Every whole-order sentence the module can produce, in both scopes - derived from the module's own
// exports rather than listed here.
//
// The list used to be hand-kept, which meant a sentence added to the copy module later sat outside
// this case for free: the guard looked like it covered the module while covering five names someone
// had typed. Now every exported builder is called with no scope and with "agreed", and every exported
// string constant is read, so a new builder joins the population the moment it is exported. A sentence
// that cannot be split fails the case below rather than shipping an unbounded deadline.
const everyRefundSentence = (): string[] => {
  const produced: string[] = [];
  for (const value of Object.values(refundCopy)) {
    if (typeof value === "string") {
      // The window constant itself is a string export that contains the window and is not a
      // sentence: every other exported string that names the window is one.
      if (value !== REFUND_WAITING_TIME && value.includes(REFUND_WAITING_TIME)) produced.push(value);
      continue;
    }
    if (typeof value !== "function") continue;
    for (const arg of [undefined, "agreed"] as const) {
      try {
        const out = (value as any)(arg);
        if (typeof out === "string" && out.includes(REFUND_WAITING_TIME)) produced.push(out);
      } catch {
        // A builder that needs arguments this loop cannot supply is not a sentence source here.
      }
    }
  }
  return [...new Set(produced)];
};

it("joins its parts back into the sentence byte for byte, for every sentence the module makes", () => {
  for (const sentence of everyRefundSentence()) {
    const parts = splitRefundSentence(sentence);
    expect(parts).not.toBeNull();
    // Byte-identical: this is the property that keeps a buyer's screen and a seller's row from
    // becoming two promises about one refund.
    expect(joinRefundSentence(parts!)).toBe(sentence);
    // And the split is where it claims to be: the window is in the clause, not the body.
    expect(parts!.body).not.toContain(REFUND_WAITING_TIME);
    expect(parts!.clause).toContain(REFUND_WAITING_TIME);
    // A sentence that is nothing but the window is all clause; every other shape keeps a body.
    if (sentence !== partialRefundNote) expect(parts!.body.length).toBeGreaterThan(20);
  }
});

it("prints the buyer update's free text whole, with the deadline on its own line", () => {
  const sentence = refundedSettledSentence();
  render(<HeadlineSentences headline={{ label: "Refunded", sentence, buyerUpdate: true }} />);

  const body = screen.getByTestId("order-headline-sentence");
  const waiting = screen.getByTestId("order-headline-sentence-waiting");
  const parts = splitRefundSentence(sentence)!;

  // Nothing bounds the body any more. It was clamped from md up while it lived in the status cell,
  // and that cell is 84px at 1024 and 155px at 1280 holding the label alone - so the bound either cut
  // the sentence into a fragment or left it a ribbon of three-word lines. The sentence prints on the
  // row's own band at every width now (the table's 934px at 1280 in the dashboard), where it sets to
  // one or two lines, and the clamp, its container and its threshold are gone rather than retuned.
  expect(tokens(body)).not.toContain("xl:line-clamp-3");
  expect(tokens(body)).not.toContain("[@container(min-width:360px)]:line-clamp-3");
  expect(tokens(body).some((token) => token.includes("line-clamp"))).toBe(false);
  expect(tokens(body).some((token) => token.includes("container"))).toBe(false);
  expect(body.textContent).toBe(parts.body);
  expect(body.textContent).not.toContain(REFUND_WAITING_TIME);

  // The deadline keeps its own line: it is the part a person acts on and it reads better standing
  // alone, and that is the whole reason the split exists now that no bound does.
  expect(waiting.textContent).toBe(parts.clause.replace(/^[\s,;]+/, ""));
  expect(waiting.textContent).toContain(REFUND_WAITING_TIME);
  expect(body.contains(waiting)).toBe(false);

  // The window is printed once in the row, not twice: the body gave it up when it moved out.
  const paragraph = body.parentElement!;
  expect(String(paragraph.textContent).split(REFUND_WAITING_TIME).length - 1).toBe(1);
});

it("leaves a sentence with no window exactly as it is, and grows no second line", () => {
  const plain = "The money is still with the payment provider while the case is decided.";
  render(<HeadlineSentences headline={{ label: "Refund in progress", sentence: plain, buyerUpdate: true }} />);

  const bounded = screen.getByTestId("order-headline-sentence");
  expect(bounded.textContent).toBe(plain);
  expect(screen.queryByTestId("order-headline-sentence-waiting")).toBeNull();
  // And no clamp at all: a sentence with no clause has nothing to keep outside a bound, so a bound
  // would only remove meaning. The cash row's reassurance lives at the end of its sentence.
  expect(tokens(bounded)).not.toContain("xl:line-clamp-3");
  expect(tokens(bounded)).not.toContain("line-clamp-2");
});

it("keeps the buyer update label, and the body it labels, in one paragraph", () => {
  const sentence = refundedCardSentence();
  render(<HeadlineSentences headline={{ label: "Refund in progress", sentence, buyerUpdate: true }} />);
  const bounded = screen.getByTestId("order-headline-sentence");
  expect(bounded.parentElement?.textContent).toContain("Buyer update:");
  expect(bounded.parentElement?.textContent).toContain(splitRefundSentence(sentence)!.body);
});

// The invariant the split's safety on money rests on.
//
// The body is the free text before the clause that names the window, and it prints on its own band
// where nothing bounds it. What must stay true is that no body carries a figure: a body is the part
// that gets separated from the clause, and an amount stranded in it would be an amount separated
// from the words that explain it - the failure the split was introduced to prevent, arrived at from
// the other side.
//
// Today it holds, and the reason is worth stating precisely because a looser version of it would be
// false: the digits in the card and settled sentences are in the window, not in the body, so those
// bodies are free of figures while their sentences are not. What the split needs is that no body
// carries a digit.
//
// The population is not a list. Two earlier versions of this case were lists - nine strings, then the
// dispatcher's arms plus six by hand - and both were incomplete in the same way: the second left out
// three constants that reach the body from order-state.ts, so a constant given a figure and a window
// stayed green. A list inside a test file is read by whoever opens the test file, and the person
// adding a sentence is looking at the module. So this drives the function that actually produces the
// split strings - `orderHeadlineForScreen` - across the states, methods, figures and delivery steps
// that feed it, and asserts over the sentence and the refund detail it returns. Nothing to remember
// and nothing to keep in step.
const CANCELLATIONS = [
  {},
  { cancelledBy: "buyer", cancelledCause: null, cancelledRefunded: true },
  { cancelledBy: "provider", cancelledCause: "shop_blocked", cancelledRefunded: true },
  { cancelledBy: "provider", cancelledCause: "session_replaced", cancelledRefunded: true },
] as const;

const headlineSentences = (): string[] => {
  const out = new Set<string>();
  const states = [null, deriveOrderState([{ seq: 1, kind: "order_placed" }] as any)];
  // Two of these fields are read off the order rather than off the facts: a failed sweep, and a case
  // that decided no refund is owed. Both are on the axes, and what each actually does here was measured
  // rather than assumed. `caseDecision` reaches an arm - with a settled figure it produces the
  // refunded-amount sentence, which is one of the thirteen. `refundFailed: true` changes the headline
  // output not at all: the failed line does not reach this producer. And the no-refund sentence never
  // appears in any combination tried, with a settled figure or without. The axes stay as guards for the
  // day either of the last two starts to reach the body.
  const CASE_DECISIONS = [null, { outcome: "no_refund" }, { outcome: "no_refund", reasonCode: "not_received" }];
  for (const deliveryStatus of DELIVERY_STATUSES) {
    for (const refundStatus of [...REFUND_STATES, null]) {
      for (const paymentMethod of ["Credit Card", "Cash on Delivery"]) {
        for (const refundMethod of ["card", "cash", null] as const) {
          for (const [settledMinor, total] of [[0, 250], [25000, 250], [8000, 250]] as const) {
            for (const refundSweepStopped of [null, "chargebackLoss"]) {
              for (const refundFailed of [true, false]) {
                for (const caseDecision of CASE_DECISIONS) {
                  for (const cancellation of CANCELLATIONS) {
                    for (const state of states) {
                      const facts = {
                        refundStatus,
                        refundSettledMinor: settledMinor,
                        total,
                        paymentMethod,
                        refundMethod,
                        refundSweepStopped,
                        refundFailed,
                        caseDecision,
                      };
                      const headline = orderHeadlineForScreen(state, facts as any, cancellation, { deliveryStatus });
                      if (headline.sentence) out.add(headline.sentence);
                      if (headline.refundDetail?.sentence) out.add(headline.refundDetail.sentence);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  return [...out];
};

it("never splits off a body that carries a figure, over every sentence the headline produces", () => {
  const sentences = headlineSentences();
  // A floor, not a target: the combination produces thirteen distinct sentences today, and the point of
  // the floor is that an enumeration which silently collapsed would pass every line below it. The real
  // guard on the population's content is the membership list in the next case, not a count here.
  expect(sentences.length).toBeGreaterThanOrEqual(10);

  for (const sentence of sentences) {
    const parts = splitRefundSentence(sentence);
    if (!parts) continue;
    // A body that is empty is not split at all - the sentence is all clause and prints whole.
    if (parts.body === "") continue;
    expect(parts.body).not.toMatch(/\d/);
  }
});

it("reaches the sentences the split actually divides, not only the ones with a window", () => {
  // A guard on the guard: the set must contain the sentences the split does divide and the one
  // constant that reaches the body from order-state.ts, so a future change that stops producing
  // either cannot leave the case passing over nothing.
  const sentences = headlineSentences();
  expect(sentences).toContain(refundedSettledSentence());
  expect(sentences).toContain(CHARGEBACK_LOST_LINE);
  expect(sentences.some((sentence) => splitRefundSentence(sentence) !== null)).toBe(true);
});

/**
 * @jest-environment jsdom
 */
// The seller's order row bounds the buyer-update sentence, and the bound is not allowed to eat the
// deadline or change a word of it.
//
// The clamp was tried once over the whole sentence and cut the timing off it: these sentences end by
// naming how long a bank takes, -webkit-line-clamp cuts by character, and the window came out as
// "5 to 10 business". The decision that came out of that is the one pinned here - the free text is
// clamped to two lines, the clause naming the window prints on its own line outside the clamp, and
// the two parts concatenate to exactly the sentence the buyer was told. No expander.
//
// The byte-identity case walks every sentence the copy module can produce rather than one example:
// splitting a sentence into parts is exactly the change that drops a comma or a space quietly, and a
// single sample would not notice.
//
// jsdom does not lay out, so this holds the structure that produces the pixels rather than the
// pixels: which element carries the clamp, what text it may carry, and that the window is a sibling
// of it rather than inside it.
import { render, screen } from "@testing-library/react";
import { HeadlineSentences } from "apps/seller-ui/src/shared/components/order-headline-sentences";
import {
  REFUND_WAITING_TIME,
  joinRefundSentence,
  partialRefundNote,
  refundedCardSentence,
  refundedSettledSentence,
  splitRefundSentence,
} from "@packages/utils/refund-copy";

// Tokens, not substrings: a class list read as a string has fooled this tree before.
const tokens = (element: Element) => String(element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

// Every whole-order sentence the module can produce, in both scopes. A sentence added here without
// a part to split fails the first case rather than shipping an unbounded deadline.
const everyRefundSentence = () => [
  refundedCardSentence(),
  refundedCardSentence("agreed"),
  refundedSettledSentence(),
  refundedSettledSentence("agreed"),
  partialRefundNote,
];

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

it("bounds the buyer update's free text and keeps the deadline outside the bound", () => {
  const sentence = refundedSettledSentence();
  render(<HeadlineSentences headline={{ label: "Refunded", sentence, buyerUpdate: true }} />);

  const bounded = screen.getByTestId("order-headline-sentence");
  const waiting = screen.getByTestId("order-headline-sentence-waiting");
  const parts = splitRefundSentence(sentence)!;

  // From xl only, where the status column has room: below it the column is 153px and a two-line
  // clamp holds about thirty characters, which turned the explanation into a fragment. A bare
  // `line-clamp-2` here fails, and that is the point - it is the rule the render disproved.
  // Three lines, because the module's longest sentence needs three in the column the cut was designed
  // for: at 1280 the column is 409px and the agreed-scope card line is 118 characters, so a two-line
  // bound cut it mid-word. Still bounded, and it fits every sentence the module can produce today.
  expect(tokens(bounded)).toContain("xl:line-clamp-3");
  expect(tokens(bounded)).not.toContain("line-clamp-3");
  expect(tokens(bounded)).not.toContain("line-clamp-2");
  expect(bounded.textContent).toBe(parts.body);
  expect(bounded.textContent).not.toContain(REFUND_WAITING_TIME);

  expect(waiting.textContent).toBe(parts.clause.replace(/^[\s,;]+/, ""));
  expect(waiting.textContent).toContain(REFUND_WAITING_TIME);
  expect(bounded.contains(waiting)).toBe(false);
  expect(tokens(waiting)).not.toContain("line-clamp-2");

  // The window is printed once in the row, not twice: the body gave it up when it moved out.
  const paragraph = bounded.parentElement!;
  expect(String(paragraph.textContent).split(REFUND_WAITING_TIME).length - 1).toBe(1);
});

it("leaves a sentence with no window exactly as it is, and grows no second line", () => {
  const plain = "The money is still with the payment provider while the case is decided.";
  render(<HeadlineSentences headline={{ label: "Refund in progress", sentence: plain, buyerUpdate: true }} />);

  const bounded = screen.getByTestId("order-headline-sentence");
  expect(bounded.textContent).toBe(plain);
  expect(screen.queryByTestId("order-headline-sentence-waiting")).toBeNull();
  // And no clamp at all: a sentence with no clause has nothing to keep outside a bound, so bounding
  // it only removes meaning. The cash row's reassurance lives at the end of its sentence.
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

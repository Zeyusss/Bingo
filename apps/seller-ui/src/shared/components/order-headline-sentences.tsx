"use client";
// The status sentence and its refund detail, in the buyer's words, rendered on the row's own band
// under the order - at every width, because no column in this table can hold it.
//
// It used to live in the status cell from md up, bounded by a line clamp. While the sentence was in
// it, that cell measured 86px at 1024, 130px at 1280, 158px at 1440 and 242px at 1920 - eight and
// twelve lines of three or four words. Holding the label alone it measures 84, 155, 187 and 283 at
// the same widths, and the sentence needs 785. Either way the bound either cut the sentence into a
// fragment or, unbounded, set it to a ribbon; neither is a sentence a seller reads. The band gives
// it the table's width: measured in the dashboard at dpr 2 over the real list with one order and no
// long neighbour content, at 1280 with the 280px sidebar the table is 934 and the band spans it, one
// or two lines for 40 to 60px of row height. The component measured on its own, with no sidebar, is
// 1214 - 934 plus 280, the same table in two frames. So the clamp, its container and its threshold
// are gone rather than retuned.
//
// The words are the buyer's. `splitRefundSentence` cuts the sentence at the clause that names the
// waiting time and the two parts concatenate to exactly the sentence, so this row and the buyer's
// page cannot disagree about what was promised; only the line break between them is the seller
// list's own decision. The clause keeps its own line because the deadline is the part a person acts
// on and it reads better standing alone - not because anything bounds the body any more, because
// nothing does.
//
// No expander. A control that reveals the rest of a sentence asks a person scanning a list to make a
// decision about a line they have not read, and there is nothing behind a bound now in any case.
import React from "react";
import { splitRefundSentence } from "@packages/utils/refund-copy";
import type { OrderHeadlineView } from "@packages/utils/order-headline";

const Sentence = ({
  sentence,
  buyerUpdate,
  testId,
}: {
  sentence: string;
  buyerUpdate: boolean;
  testId: string;
}) => {
  const parts = splitRefundSentence(sentence);
  // A sentence with no window keeps its exact words and grows no second line.
  const body = parts ? parts.body : sentence;
  // The separator is the only thing trimmed: it belongs to the join, not to the line.
  const clause = parts ? parts.clause.replace(/^[\s,;]+/, "") : null;
  return (
    <p className="mt-1 text-sm text-gray-600">
      {buyerUpdate && (
        <>
          <span className="text-xs font-medium">Buyer update:</span>{" "}
        </>
      )}
      {body && <span data-testid={testId}>{body}</span>}
      {clause && (
        // A sentence that is only the window is all clause and no body: it prints whole, on its own
        // line only when there is a body above it to be its own line under.
        <span data-testid={body ? `${testId}-waiting` : testId} className={body ? "mt-0.5 block" : undefined}>
          {clause}
        </span>
      )}
    </p>
  );
};

export const HeadlineSentences = ({ headline }: { headline: OrderHeadlineView }) => (
  <>
    {headline.sentence && (
      <Sentence sentence={headline.sentence} buyerUpdate={headline.buyerUpdate} testId="order-headline-sentence" />
    )}
    {headline.refundDetail && (
      <Sentence
        sentence={headline.refundDetail.sentence}
        buyerUpdate={headline.refundDetail.buyerUpdate}
        testId="order-headline-refund-detail"
      />
    )}
  </>
);

export default HeadlineSentences;

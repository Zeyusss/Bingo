"use client";
// The status sentence and its refund detail, in the buyer's words, rendered in two places: inside
// the status column from md up, and on the row's own line below md, because a money sentence that
// has to wrap seven times inside a narrow cell is a sentence nobody reads.
//
// Bounded, but not by cutting the sentence. A two-line clamp over the whole thing was tried here and
// cut the timing off the end of it: these sentences end by naming how long a bank takes,
// -webkit-line-clamp cuts by character, and the window came out as "5 to 10 business". The window is
// the part a person acts on, so it moved out of the bound instead - the free text is clamped to two
// lines and the clause that names the window prints on its own line below it, whole.
//
// The words are the buyer's. `splitRefundSentence` cuts the sentence at that clause and the two
// parts concatenate to exactly the sentence, so this row and the buyer's page cannot disagree about
// what was promised; only the line break between them is the seller list's own decision.
//
// No expander. A control that reveals the rest of a sentence asks a person scanning a list to make a
// decision about a line they have not read, and the deadline is already outside the bound, so the
// only thing behind the clamp is explanation.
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
  // A sentence with no window keeps its exact words, is still bounded, and grows no second line.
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
      {body && (
        // Clamped only where the column has room for it, and only when there is a clause to keep
        // outside the clamp. Below xl the status column is 153px, which holds about thirty
        // characters at two lines - the explanation became a fragment and the deadline became the
        // bulk of the cell, so the row is allowed to be taller there instead. A sentence with no
        // clause is never clamped at all: there is nothing to preserve outside the bound, so
        // bounding it only removes meaning.
        //
        // Three lines, not two. At 1280 the column is 409px and the module's longest sentence - the
        // agreed-scope card line, 118 characters - needs three, so a two-line bound cut the third and
        // ended mid-word. The bound was chosen before the longest sentence was measured against the
        // column; the measurement is what corrected it, and three still bounds the row.
        <span data-testid={testId} className={parts ? "xl:line-clamp-3" : undefined}>
          {body}
        </span>
      )}
      {clause && (
        // A sentence that is only the window is all clause and no body: it prints whole, and it is
        // never the thing that gets bounded.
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

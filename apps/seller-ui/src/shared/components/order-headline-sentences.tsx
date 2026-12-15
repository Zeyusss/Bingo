"use client";
// The status sentence and its refund detail, in the buyer's words, rendered in two places: inside
// the status column from md up, and on the row's own line below md, because a money sentence that
// has to wrap seven times inside a narrow cell is a sentence nobody reads.
//
// Bounded, but not by cutting the sentence. A clamp over the whole thing was tried here and cut the
// timing off the end of it: these sentences end by naming how long a bank takes, -webkit-line-clamp
// cuts by character, and the window came out as "5 to 10 business". The window is the part a person
// acts on, so it moved out of the bound instead - the free text is clamped and the clause that names
// the window prints on its own line below it, whole.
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
        // Three lines. Measured on the live stack at 1280: the sentence element is 342px wide, and a
        // three-line bound holds roughly 110-120 characters of this copy. That 342 is measured with a
        // browser and a fixture, not reasoned about; the 409 this comment used to carry was nobody's
        // measurement. A two-line bound cut the third line mid-word at "your provider complet", which
        // is what corrected the count.
        //
        // The bound reaches only the sentences that carry a waiting clause, and those are not the
        // longest ones. The longest the record produces - the unrecorded-amount line at 118
        // characters and the unconfirmed-refund line at 128, both measured on the same run - carry no
        // clause and are therefore never clamped at all; the one sentence the bound actually holds is
        // the shortest, the settled line's 63-character body, using two of its three lines. That is
        // deliberate: the clamp exists to keep the deadline outside the cut, and a sentence with no
        // clause has no deadline to keep outside it. A bound on those would only remove meaning, and
        // deciding to bound them anyway is a product decision about row heights rather than this
        // component's.
        //
        // It is not inert, and calling it that would be the wrong thing to leave behind. The longest
        // body the bound actually holds is 112 characters, and three lines holds roughly 110-120 at the
        // measured width - so it fits today with very little margin. The next person who lengthens a
        // sentence by a few words is the one who makes it bite, and they should know that.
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

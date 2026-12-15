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
        // outside the clamp. A sentence with no clause is never clamped at all: there is nothing to
        // preserve outside the bound, so bounding it only removes meaning.
        //
        // The question is the column's own width, not the viewport's. It was `xl:` - a breakpoint on
        // the window - and the window does not decide this cell: the table is w-full with automatic
        // layout, so columns are distributed by content, and a row whose other cells carry long text
        // takes width from this one at any viewport. Measured on this tree's own compiled Tailwind,
        // over the real component's DOM in a browser: the status cell is 188px at 1280 and 142px at
        // 1024 with an ordinary row, and 83px and 37px with a long buyer name beside it. A viewport
        // breakpoint therefore clamped a column that had no room at 1280, which is the fragment #1869
        // exists to prevent, arriving by another route.
        //
        // So the status cell is a query container and the bound is a container query. Both are
        // written as arbitrary values rather than the `@container` / `@[360px]:` utilities, because
        // those are not in this repo's Tailwind: container queries are core in v4 and a plugin
        // (`@tailwindcss/container-queries`) in v3, and this tree is 3.4.3 with only typography
        // installed. Compiled and checked, not assumed: `@container` and `@[360px]:line-clamp-3`
        // generate no CSS here, while `[container-type:inline-size]` and
        // `[@container(min-width:360px)]:line-clamp-3` generate the container and a real `@container`
        // rule around the clamp - verified in a browser at 300px (no clamp) and 380px (three lines).
        //
        // The threshold
        // is measured rather than chosen by taste, and 320 was checked and rejected: at 360px the
        // longest body the record produces (112-118 characters) sets in exactly three lines, and at
        // 340 and below it sets in four, so a three-line bound there cuts a line of the copy it is
        // asked to hold. At 320 the same body needs five. 360 is the width at which the bound stops
        // biting.
        //
        // Three lines, not two: a two-line bound cut the third line mid-word at "your provider
        // complet", which is what corrected the count.
        //
        // The failure direction is deliberate, because the next person will otherwise simplify this
        // back to a media query. Without container-query support the variant does nothing and the
        // body prints whole: an untruncated paragraph, a taller row, and no fragment. A clamp that
        // applied by default would give the fragment instead, on exactly the narrow columns it cannot
        // serve. Below the threshold the body is a short paragraph rather than a truncated one for
        // the same reason - no clamp is honest, and one line would only be honest if the cell had a
        // line to give.
        //
        // It is not inert where it applies, and calling it that would be the wrong thing to leave
        // behind: the longest body the bound holds is 112 characters, and three lines hold roughly
        // 110-120 at the width the query turns on at. The next person who lengthens a sentence by a
        // few words is the one who makes it bite.
        <span data-testid={testId} className={parts ? "[@container(min-width:360px)]:line-clamp-3" : undefined}>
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

// The line under a held order, as a component so it can be rendered and read
// without a browser: the page fetches and lays the table out, this draws.
//
// A refused release carries why, which case's close asked and when. The queue is
// where the held order is listed, so the reason belongs on it - but the eight
// centred cells have no width to give a sentence, and inside one of them the
// reason printed as a twenty-line sliver. A line of its own is the same
// information at the width the table already has.
//
// The line is pinned to the visible edge of the table, because the table is wider
// than its card at 1024 and 1280: the note was mapped to the table's width, so a
// sentence ran off the right edge and a person read it up to "...on this order,
// so sc" and never reached "the money stayed held". Sticky alone does not fix
// that - the box stays as wide as the cell and the text still runs past the edge -
// so the width comes from the scroll container's own clientWidth, measured, and
// re-measured when the container changes size.
//
// Read only: nothing here writes a refusal, a case or a release.
"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  hasReleaseRefusal,
  releaseRefusalOrigin,
  releaseRefusalSentence,
} from "@packages/utils/release-refusal";
import { orderReferenceOf } from "@packages/utils/order-number";

const ReleaseRefusalNote = ({ order }: { order: any }) => {
  const box = useRef<HTMLDivElement | null>(null);
  // 0 until the first measurement. The note still renders (a zero-width box is a
  // layout the browser settles in one frame), and the text is in the DOM either
  // way, so nothing is hidden from a reader who gets the markup before the effect.
  const [visibleWidth, setVisibleWidth] = useState(0);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    // The Table component wraps the table in the div that scrolls it sideways.
    const scroller = el.closest("table")?.parentElement ?? null;
    if (!scroller) return;
    const measure = () => setVisibleWidth(scroller.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  if (!hasReleaseRefusal(order)) return null;

  return (
    <div
      ref={box}
      data-release-refusal-note={order.id}
      // The width is the visible part of the table, not the table: with the box as
      // wide as the cell, the sentence runs past the card's edge and is clipped.
      style={
        visibleWidth > 0
          ? { position: "sticky", left: 0, width: visibleWidth }
          : undefined
      }
      className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-4 py-2 text-xs leading-snug"
    >
      {/* Which order this line is about, first: several notes on one screen, and
          a person whose eye lands on a strip should not have to look up a row.
          The same reference the table's own column prints, from the one helper that
          decides it: this line printed a hex fragment while the row it hangs under
          printed ORD-1042, so one order was named two ways on one screen. */}
      <span className="font-mono font-medium text-amber-900">
        {orderReferenceOf(order)}
      </span>
      <span className="font-medium text-amber-900">Money held</span>
      {/* [overflow-wrap:anywhere] rather than break-words: the code on the origin
          line can be a single unbreakable word. */}
      <span className="text-gray-700 [overflow-wrap:anywhere]">
        {releaseRefusalSentence(order.releaseRefusedReason)}
      </span>
      <span className="text-gray-500 [overflow-wrap:anywhere]">
        {releaseRefusalOrigin(order)}
      </span>
    </div>
  );
};

export default ReleaseRefusalNote;

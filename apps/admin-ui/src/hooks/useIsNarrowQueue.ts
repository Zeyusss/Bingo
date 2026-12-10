"use client";

import { useEffect, useState } from "react";

/**
 * The width below which the admin queues stop being tables.
 *
 * Measured, not chosen. The reconciliation queue's seven cells need 1038px in the worst
 * case a real row produces - Order 113, Buyer 128, Shop 128, Total 114, Method 149 (a cash
 * row prints "Cash on delivery", which cannot wrap), Waiting 85, and the action column's
 * 288px floor - measured across all eight action families with long buyer and shop names.
 * The chrome around the card is 394px at every width: the 280px sidebar, 64px of content
 * padding, 48px of page padding and the card's 2px border. 1038 + 394 = 1432, so the table
 * needs a 1440px viewport before nothing is hidden behind its pinned column.
 *
 * The narrow arithmetic is what it replaced: at 1024 the card is 632, the table was 344px
 * wider than the card, and the pinned column covered three of the seven headings.
 */
export const WIDE_QUEUE_MIN_VIEWPORT_PX = 1440;

const QUERY = `(max-width: ${WIDE_QUEUE_MIN_VIEWPORT_PX - 1}px)`;

/**
 * Whether the queue should draw its stacked rows instead of its table.
 *
 * A media query rather than the two-anatomies-in-the-DOM pattern the seller's orders
 * table uses, because these queues carry money controls: two copies of every button in
 * one document is two tab stops, two ids for the same `aria-describedby`, and a test that
 * cannot tell the visible control from the hidden one. Only one anatomy is ever rendered.
 *
 * False before the first effect, so a document without `matchMedia` (jsdom, a crawler)
 * gets the table, which is what it got before this existed.
 */
export const useIsNarrowQueue = (): boolean => {
  const [narrow, setNarrow] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(QUERY);
    const onChange = () => setNarrow(list.matches);
    onChange();
    // Safari before 14 has addListener only, and this app is opened on whatever the
    // operator has.
    if (typeof list.addEventListener === "function") {
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    }
    list.addListener?.(onChange);
    return () => list.removeListener?.(onChange);
  }, []);

  return narrow;
};

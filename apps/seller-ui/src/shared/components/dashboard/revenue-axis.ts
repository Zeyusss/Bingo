import { formatEgpCompact } from "@packages/utils/currency";

/**
 * Where the y-axis title and the plot edge go, given the widest label the axis will print.
 *
 * The title is rotated -90 and sits to the left of the tick labels, so it has to clear the
 * widest of them. A fixed pair of numbers is only right for the fixture it was measured on:
 * `left: 104` with `legendOffset: -88` was measured against "1,000 EGP" (64px) and cleared it
 * by 4.4px, but at 10,000 EGP a day the widest label is "10,000 EGP" (70.8px) and the title
 * lands 2.8px inside it, three rows deep - the R of "Revenue" sitting on the 3 of 35,000. A
 * shop taking 10,000 EGP a day is ordinary, so the numbers come from the label instead.
 *
 * The label is not abbreviated to make this easier: the axis says "60,000 EGP" like the rest
 * of the product, and a shortened axis would be a second number format to keep consistent.
 */

// 13px tick text, measured in the browser on the two labels above: 64px for nine characters
// and 70.8px for ten, so 7.1px per character. Digits, commas and the unit are all monospaced
// enough at this size that a character count is a fair measure.
const LABEL_PX_PER_CHAR = 7.1;
// The rotated title's own height at 14px, and the gap it keeps from the label beside it.
// The rotated glyph box renders 16px wide at 14px, so the title's right edge sits 1px right of
// this model, and the char-count label model under-measures a short label: "100 EGP" models 50px
// against 52.8px measured, and a wider label grows toward the title. Together the model is ~4px
// optimistic: 12px predicted in the small case, 8.2px measured. Do not tighten these to 12px of
// predicted clearance; that reintroduces the collision the fixture caught.
const TITLE_STRIP = 14;
const TITLE_GAP = 5;
// The space nivo puts between a tick label and the axis line.
const TICK_PADDING = 12;
// Below this the plot is narrower than the card wants, so the margin never goes under it.
const MIN_MARGIN_LEFT = 104;

export interface YAxisGeometry {
  /** The widest label the axis will print, as the axis prints it. */
  label: string;
  labelWidth: number;
  legendOffset: number;
  marginLeft: number;
  /** Horizontal gap between the title's right edge and the label's left edge. */
  clearance: number;
}

export const yAxisGeometry = (maxValue: number): YAxisGeometry => {
  const label = formatEgpCompact(maxValue);
  const labelWidth = Math.ceil(label.length * LABEL_PX_PER_CHAR);
  // Title centre sits this far left of the axis line; its right edge is half a strip right of that.
  const legendOffset = -(labelWidth + TICK_PADDING + TITLE_STRIP + TITLE_GAP);
  // The margin carries the label, the title's strip, the gap, and a little air at the card edge.
  const marginLeft = Math.max(
    MIN_MARGIN_LEFT,
    labelWidth + TICK_PADDING + 2 * TITLE_STRIP + TITLE_GAP + 4,
  );
  const titleRight = marginLeft + legendOffset + TITLE_STRIP / 2;
  const labelLeft = marginLeft - TICK_PADDING - labelWidth;
  return { label, labelWidth, legendOffset, marginLeft, clearance: labelLeft - titleRight };
};

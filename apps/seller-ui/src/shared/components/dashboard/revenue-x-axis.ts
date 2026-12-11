// How many day labels an x axis can carry at a given width.
//
// The step used to come from the point count alone - one label every ceil(points / 8) - so a
// thirty-day window always drew eight labels whatever the card was doing. At 390 the card is
// about 250px wide inside its axes, and eight "9 Dec" labels at 13px need roughly 350px, so they
// printed on top of each other and the axis read as a grey band. The step now also knows how
// wide the chart is: the same thirty days draw three labels on a phone and eight on a desktop.
//
// A label is "9 Dec" - the shared formatter's day-and-month - measured at about 34px at 13px,
// plus the gap a reader needs between two of them, so 72px of axis per label is the figure this
// rounds to. The arithmetic is here rather than in the component so it can be read and tested
// without a browser, the same way revenue-axis.ts holds the y axis.
export const PX_PER_X_LABEL = 72;

/** The most labels an axis this wide should carry, never fewer than two. */
export const maxXLabelsFor = (widthPx: number): number => {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return 8;
  return Math.max(2, Math.min(8, Math.floor(widthPx / PX_PER_X_LABEL)));
};

/**
 * One label every `step` points. With no width known - server render, a test, a chart that has
 * not been measured yet - it falls back to the old eight, so nothing depends on a measurement
 * having happened.
 */
export const xTickStepFor = (pointCount: number, widthPx?: number): number => {
  const points = Math.max(1, Math.floor(pointCount));
  const labels = widthPx === undefined ? 8 : maxXLabelsFor(widthPx);
  return Math.max(1, Math.ceil(points / labels));
};

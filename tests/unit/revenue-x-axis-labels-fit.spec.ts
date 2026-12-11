// The revenue chart's day labels must fit the width the card actually has.
//
// The step was derived from the point count alone - one label every ceil(points / 8) - so a
// thirty-day window drew eight labels whatever the card was doing. On a 390px phone the plot is
// about 250px wide inside its axes and eight "9 Dec" labels at 13px need roughly 350px, so they
// printed over each other and the axis read as a grey band. A wide card can carry all eight; a
// phone cannot. The step now knows the width.
//
// These cases pin the label count at the two widths a seller actually gets, and pin the old
// behaviour for the unmeasured case, so the fallback cannot drift.
import {
  maxXLabelsFor,
  xTickStepFor,
} from "../../apps/seller-ui/src/shared/components/dashboard/revenue-x-axis";

// Labels the axis prints for `points` points at a given step: indices 0, step, 2*step, ...
const labelsDrawn = (points: number, widthPx?: number): number =>
  Math.ceil(points / xTickStepFor(points, widthPx));

describe("the revenue chart's x-axis labels fit the width they are drawn in", () => {
  it("draws three day labels for thirty days on a phone-width card", () => {
    expect(labelsDrawn(30, 250)).toBe(3);
  });

  it("still draws eight for thirty days on a desktop card", () => {
    expect(labelsDrawn(30, 800)).toBe(8);
  });

  // Every width the axis claims a label for has the room for it: the labels a step produces
  // never need more width than the axis has, at the 72px a "9 Dec" label plus its gap occupies.
  it.each([180, 250, 320, 390, 520, 640, 800, 1200])(
    "never needs more width than the axis has at %ipx",
    (widthPx) => {
      const drawn = labelsDrawn(30, widthPx);
      expect(drawn).toBeGreaterThanOrEqual(2);
      expect(drawn * 72).toBeLessThanOrEqual(Math.max(144, widthPx));
    },
  );

  // Unmeasured - server render, a test, a chart that has not laid out - is the eight it always
  // drew, so nothing about the old behaviour depends on the observer having fired. The count is
  // the old formula's own: 14 points step by 2 and draw seven labels, not eight, and that
  // rounding is not what this file changes.
  it.each([7, 14, 30, 90, 365])(
    "keeps the old eight-label step for %i points when no width is known",
    (points) => {
      expect(xTickStepFor(points)).toBe(Math.max(1, Math.ceil(points / 8)));
      expect(labelsDrawn(points)).toBeLessThanOrEqual(8);
      expect(labelsDrawn(points)).toBeGreaterThanOrEqual(2);
    },
  );

  // A width too narrow for two labels still gets two: a single unlabelled axis tells a seller
  // nothing, and two labels overlap far less than eight do.
  it("never goes below two labels however narrow the card", () => {
    expect(maxXLabelsFor(40)).toBe(2);
    expect(maxXLabelsFor(1)).toBe(2);
    expect(maxXLabelsFor(0)).toBe(8);
    expect(maxXLabelsFor(Number.NaN)).toBe(8);
  });

  it("steps by at least one point, even for an empty window", () => {
    expect(xTickStepFor(0, 250)).toBe(1);
    expect(xTickStepFor(-5, 800)).toBe(1);
    expect(xTickStepFor(1, 1200)).toBe(1);
  });
});

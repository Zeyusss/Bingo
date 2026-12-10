// The y-axis title on Revenue Trends must clear the widest label the axis prints.
//
// The title is rotated -90 and sits left of the tick labels. The fixed pair (left: 104,
// legendOffset: -88) was measured against "1,000 EGP" and clears it by 4.4px; at 10,000 EGP
// a day the widest label is "10,000 EGP" (70.8px) and the title lands 2.8px inside it, three
// rows deep, so the R of "Revenue" sits on the 3 of 35,000. A shop taking 10,000 EGP a day is
// ordinary in EGP, which is why these cases pin the clearance at the fixtures a seller reaches
// rather than at the one the numbers were measured on.
//
// This fails on the pinned pair at 10,000 and above and passes only when the geometry is
// derived from the label.
import { yAxisGeometry } from "../../apps/seller-ui/src/shared/components/dashboard/revenue-axis";

const FIXTURES = [100, 1_000, 10_000, 35_000, 60_000, 1_270_000];

describe("the revenue chart's y-axis title clears its widest label", () => {
  it.each(FIXTURES)("at %i EGP a day", (max) => {
    const geometry = yAxisGeometry(max);

    // Positive clearance at every fixture, with a few pixels to spare rather than zero.
    expect(geometry.clearance).toBeGreaterThanOrEqual(4);
    expect(geometry.legendOffset).toBeLessThan(0);
    // The plot never narrows past the width the card was measured at.
    expect(geometry.marginLeft).toBeGreaterThanOrEqual(104);
  });

  it("spends margin, not clearance, as the label grows", () => {
    const small = yAxisGeometry(100);
    const large = yAxisGeometry(60_000);

    expect(large.label).toBe("60,000 EGP");
    expect(large.marginLeft).toBeGreaterThan(small.marginLeft);
    expect(large.legendOffset).toBeLessThan(small.legendOffset);
  });

  // The two labels the browser was measured on. The model may over-estimate a label's width -
  // that costs a few pixels of plot - but it must never under-estimate it, because an
  // under-estimate is the overlap this whole file exists to prevent, and the clearance
  // arithmetic above cannot see it (the gap it asserts is built from the same model).
  it.each([
    ["1,000 EGP", 1_000, 64],
    ["10,000 EGP", 10_000, 70.8],
  ])("models %s as at least the %spx the browser measured", (label, max, measured) => {
    const geometry = yAxisGeometry(max as number);

    expect(geometry.label).toBe(label);
    expect(geometry.labelWidth).toBeGreaterThanOrEqual(measured as number);
  });
});

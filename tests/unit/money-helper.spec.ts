// The shared money arithmetic, against the expressions it replaces.
//
// Every site it serves is a reduce of quantity x sale_price with an optional round
// at the end, so the helper has to agree with those literally, input for input.
// This is what makes moving a site onto it a change of no output: the site pins in
// money-line-totals.spec.ts ran on the base commit before the helper existed, and
// they are unchanged by the move.
import { lineAmount, sumLineAmounts, toPiastres } from "../../apps/order-service/src/utils/money";

describe("the helper against the expressions it replaces", () => {
  const lines = [
    { quantity: 1, sale_price: 10.005 },
    { quantity: 1, sale_price: 0.005 },
    { quantity: 3, sale_price: 9.95 },
    { quantity: 1, sale_price: 30.125 },
    { quantity: 100, sale_price: 4.35 },
  ];
  const rawSum = (ls: typeof lines) => ls.reduce((sum, l) => sum + l.quantity * l.sale_price, 0);

  it("multiplies a line the way the sites do", () => {
    for (const l of lines) expect(lineAmount(l)).toBe(l.quantity * l.sale_price);
  });

  it("sums a set of lines to the same float the sites build", () => {
    expect(sumLineAmounts(lines)).toBe(rawSum(lines));
    expect(sumLineAmounts([])).toBe(0);
    expect(sumLineAmounts(lines.slice(0, 2))).toBe(rawSum(lines.slice(0, 2)));
    // Not a rounded sum: 10.005 + 0.005 is 10.010000000000002 in binary.
    expect(sumLineAmounts(lines.slice(0, 2))).toBe(10.010000000000002);
  });

  it("rounds to piasters the way the sites do", () => {
    for (const v of [29.849999999999998, 26.869999999999997, 60.25, 0.125, 10.010000000000002, 0]) {
      expect(toPiastres(v)).toBe(Math.round(v * 100) / 100);
    }
    expect(toPiastres(29.849999999999998)).toBe(29.85);
    expect(toPiastres(30.125)).toBe(30.13);
  });
});

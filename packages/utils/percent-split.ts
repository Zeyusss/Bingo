// Whole-number percentages that add up to 100.
//
// Rounding each share on its own does not: three equal buckets each round to 33
// and print 99%. The largest-remainder method floors every share, then hands the
// leftover points one at a time to the shares with the biggest fractional part, so
// the parts always sum to 100 and no share moves by more than a point from its
// rounded value. Ties go to the earlier entry, so the answer is stable.
//
// A total of 0 gives every share 0, not 100: there is nothing to split.
export const splitPercentages = (counts: number[]): number[] => {
  const total = counts.reduce((sum, n) => sum + (n > 0 ? n : 0), 0);
  if (total <= 0) return counts.map(() => 0);

  const exact = counts.map((n) => ((n > 0 ? n : 0) / total) * 100);
  const floors = exact.map(Math.floor);
  let leftover = 100 - floors.reduce((sum, n) => sum + n, 0);

  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - floors[index] }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);

  for (const { index } of byRemainder) {
    if (leftover <= 0) break;
    floors[index] += 1;
    leftover -= 1;
  }
  return floors;
};

// A figure a screen can stand behind, or the app's own words for one it cannot.
//
// An order carrying `total: 1e308` is a readable double that cannot be priced: the formatter prints
// all 309 digits of it, and the server refuses the same figure. "Can I print this figure" is a
// presentation question, so the rule lives beside the formatter rather than inside the first screen
// that hit it - it was written inside the buyer's money block (#2981) and every other screen that
// prints a total had the same defect, which is why it is here now.
//
// Three facts, three answers:
//   absent      the row carries nothing - the dash, the app's word for "there is nothing here". A
//               figure that was never set is not a figure that could not be read, and the sentence
//               would tell a reader we failed to read a total the row does not carry.
//   unreadable  the figure exists and its cents are not real: `Number.isSafeInteger(Math.round(
//               amount * 100))` is false once a double can no longer hold the piastre, so a total one
//               piastre off would print as its neighbour. 1e308 is the filed case.
//   exact       everything else, including a legitimate seven-figure total. The guard is on the
//               figure being formattable, not on the total being large.
//
// The dash is written here rather than imported from `currency` because several suites mock that
// module with a partial factory that exposes exactly what it lists, and a name imported from it is
// undefined under those mocks. `buyer-money-block.spec.ts` pins the character against
// `MISSING_AMOUNT`, so the two cannot drift.
import { formatEgp } from "./currency";

export const MISSING_FIGURE = "\u2014";

export const UNREADABLE_FIGURE = "We could not read this figure.";

export const readableEgp = (value: number | string | null | undefined): string => {
  if (value === null || value === undefined || value === "") return MISSING_FIGURE;
  const amount = Number(value);
  if (!Number.isFinite(amount) || !Number.isSafeInteger(Math.round(amount * 100))) {
    return UNREADABLE_FIGURE;
  }
  return formatEgp(value);
};

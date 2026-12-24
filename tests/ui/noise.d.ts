// The shapes `noise.js` exports, written from the module: the list is regular expressions, the
// haystack is how many characters of a line are tested, and `isNoise` answers whether any of them
// matches that prefix.
export const NOISE: RegExp[];
export const NOISE_HAYSTACK: number;
export function isNoise(issue: string): boolean;

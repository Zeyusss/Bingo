// The shapes `noise.js` exports, written from the module: the list is regular expressions, the
// haystack is how many characters of a line are tested, and `isNoise` answers whether any of them
// matches that prefix.
export const NOISE: RegExp[];
export const NOISE_HAYSTACK: number;
export function isNoise(issue: string): boolean;

// The run's summary line, counted the way the gate decides: a step blocks when it raised an error
// or carried an issue the list above does not excuse. `ui.mjs` builds each finding with an `error`
// (null when the step did not throw) and the `issues` it collected.
/** The one predicate the exit code and the summary sentence both apply. */
export function isBlocking(finding: { error?: string | null; issues: string[] }): boolean;
export function summaryLine(findings: { error?: string | null; issues: string[] }[]): string;

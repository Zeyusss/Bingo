// The shapes the unit-suite summary takes and returns. Declared beside the module rather than
// converting it to TypeScript, for the reason tests/e2e/results-summary.d.ts gives: the workflow
// runs it with `node`, and the unit spec imports the same file.
export type JestSummary = {
  tests: string | null;
  suites: string | null;
  failedSpecs: string[];
  /** Names the log blamed that are not specs in this tree, counted so the page can say so. */
  unnamed: number;
};
export declare const parseJestSummary: (text: string, options?: { specExists?: (spec: string) => boolean }) => JestSummary;
export declare const summaryLines: (
  text: string,
  options?: { log?: string; missing?: boolean; unreadable?: boolean; specExists?: (spec: string) => boolean },
) => string[];
export declare const main: (argv: string[]) => number;

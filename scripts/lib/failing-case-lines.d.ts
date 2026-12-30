// Types for scripts/lib/failing-case-lines.js, which the gate runner imports and a spec imports.
// The module is plain CommonJS so the runner can load it without a transform; this is what a
// TypeScript caller sees.
//
// It is declared rather than left to inference because the specs project compiles with
// `allowJs: false`: an import of the `.js` with no declaration beside it is TS7016, and ts-jest
// transpiles without diagnostics, so the suite stays green while both changed-file compile
// instruments refuse the file. Six other libraries in this directory are declared the same way.
//
// The exports are the module's, not its callers' - `caseLines` and the cap it defaults to.

/**
 * The parsers `scripts/name-failing-cases.js` knows: jest's `FAIL`/`●` blocks, the flows runner's
 * `FAIL <flow>: <why>` lines, and the commit-identity gate's refused-commit blocks. Anything else
 * throws in the parser rather than being read as a fourth, so `null` - a step with no parser at
 * all - is the one value that means "no case lines here".
 */
export type CaseFlavour = "jest" | "flows" | "identity";

export interface CaseLines {
  /** One `CASE` line per failing case, capped at `max`, then a `... and N more` line. */
  lines: string[];
  /** How many the parser found, before the cap. */
  total: number;
  /** Whether it named anything: false is the caller's cue to print the raw tail instead. */
  named: boolean;
}

/** More than this and the runner prints a second wall of text; the step's own output has the rest. */
export const MAX_CASES: number;

/**
 * The lines to print under a failed step.
 *
 * `flavour` comes from the step's command, so a step the parser does not know yields no lines
 * rather than a guess.
 */
export function caseLines(
  output: string,
  flavour: CaseFlavour | null,
  options?: { max?: number },
): CaseLines;

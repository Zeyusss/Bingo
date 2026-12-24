// The shape `strip-comments.js` returns, written from the module rather than from its callers.
//
// `stripComments` walks characters and returns a string the same length as its input with the
// same line numbers, so a reader that reports a position can compare it against the file. It
// blanks comments and leaves strings alone, because a `//` inside a URL is not a comment.
//
// `stripCommentsAndStrings` is the same pass with the strings blanked too, for a reader that must
// not see a call written inside a message.
//
// `blankedRanges` is the same walk with the spans kept: every run of characters the pass blanked,
// as `{start, end, kind}` offsets into the input, from `walkSource`'s `blank` at :227. It is
// declared here rather than left out because it has an importer after all - `check-csrf-callers`
// re-exports it at :42 and :851, and a spec reads it through that module. An undeclared export
// would have surfaced as a TS2305 in a file that never mentions this one.
export interface BlankedRange {
  start: number;
  end: number;
  /** What the span was: a comment, a string, or a regex literal. */
  kind: string;
}

export function stripComments(src: string): string;
export function stripCommentsAndStrings(src: string): string;
export function blankedRanges(src: string): BlankedRange[];

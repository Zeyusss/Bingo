// The shapes `check-csrf-callers.js` returns, written from the module.
//
// The scan reads every call under `apps/` that reaches a path a CSRF guard covers and decides
// whether the call carries the token that guard requires. It resolves what a call goes through
// rather than what it is called: the same call text on the package and on a shared instance has to
// come out differently, which is what the fixture tree exists to prove.
//
// Two of its lists are settled in files rather than in code - one for calls the scan cannot
// resolve, one for call-shaped tokens the stripper removed - and each is split into what an entry
// clears, what is still open, and the entries that clear nothing. Those are separate keys because
// they mean different things: an open call is a real call the gate cannot decide, a suppressed
// token is not a call at all, and folding them together would make one count mean two things.

/** A call-shaped token: where it starts and ends in the source, and its text. */
export interface CallToken {
  start: number;
  end: number;
  text: string;
}

/** A span the stripper blanked, re-exported from `scripts/lib/strip-comments`. */
export interface BlankedRange {
  start: number;
  end: number;
  kind: string;
}

/** A call the scan cannot decide, as it is written to the allowlist file for review. */
export interface UndecidedCall {
  where: string;
  file: string;
  line: number;
  text: string;
  /** The text of the physical line the call starts on, comments blanked: the allowlist's key. */
  sourceLine: string;
}

/** A call-shaped token the stripper removed, with the rule that removed it. */
export interface SuppressedToken {
  where: string;
  file: string;
  line: number;
  text: string;
  rule: string;
}

export interface CsrfScanResult {
  /** One line per guarded path the scan found, as `file:line`. */
  guardedPaths: string[];
  /** Paths that carry only parameters, so no caller can be matched to them. */
  unverifiableRoutes: string[];
  /** Registrations whose path this reader cannot resolve, one line each. */
  unresolvedRoutes: string[];
  /** Modules that carry the token, one line each. */
  tokenModules: string[];
  /** Calls that reach a guarded path without the token. */
  violations: string[];
  /** Calls still open: no allowlist entry clears them. */
  undecided: string[];
  allowedUndecided: string[];
  unusedAllowlist: string[];
  /** Entries that clear more than one call, so none of those calls was reviewed. */
  overClearedAllowlist: string[];
  unkeyedAllowlist: string[];
  /** The undecided calls themselves, before the allowlist is applied. */
  undecidedRaw: UndecidedCall[];
  suppressed: string[];
  allowedSuppressed: string[];
  unusedSuppressed: string[];
  unkeyedSuppressed: string[];
  /** The suppressed tokens themselves, before the suppressed file is applied. */
  suppressedRaw: SuppressedToken[];
}

export function scanCsrfCallers(root: string): CsrfScanResult;
/** The exit code: 1 when anything was reported, 0 when the run is clean. */
export function report(
  root: string,
  out?: (line: string) => void,
  err?: (line: string) => void,
): number;
export function callShapedTokens(source: string): CallToken[];
/**
 * Re-exported from `scripts/lib/strip-comments`: the spans its passes blanked.
 *
 * Declared here a second time rather than re-exported, which is one statement of one function
 * too many. The fix, when either file is next opened, is
 * `export { blankedRanges } from "./lib/strip-comments";` with the type imported from the one
 * place that defines it. It is not done here because it would make this cut depend on the
 * declaration in the other file having landed first, and the duplication is the smaller cost.
 */
export function blankedRanges(src: string): BlankedRange[];
export function appsFilesOnDisk(root: string): string[];
export function appsFilesRead(root: string): string[];
export function unreadAppFiles(root: string, read: string[]): string[];

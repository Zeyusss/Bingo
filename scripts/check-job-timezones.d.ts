// The shapes `check-job-timezones.js` returns, written from the module.
//
// The scan reads every `scheduleJob(` call under `apps/*/src/jobs`, works out what clock its cron
// expression fires on, and reports the calls that name no clock, that declare no maximum gap, that
// fire less than twice inside the window the check walks, or that fire further apart than they
// declare. The lists it returns are all strings: a finding here is a line meant for a person.

export interface ScheduledCall {
  file: string;
  line: number;
  args: string[];
  /** The `max-gap` the call declares above it, in minutes, or null when it declares none. */
  declared: number | null;
}

/**
 * What `displayZoneOf` found, which is five shapes and not two. The site either is not there or
 * cannot be read; it either names a zone literal or names a constant; and a constant that resolves
 * to exactly one definition is read, while one that resolves to none or to several is unresolved.
 * The two `read` arms differ: the literal carries `zone` and `line`, the constant adds `via` and
 * `definedAt`. Kept as two arms rather than one with optional fields, because a reader that wants
 * `definedAt` is reading the constant case and has to say so.
 */
export type DisplayZone =
  | { state: "absent" }
  | { state: "unreadable" }
  | { state: "read"; zone: string; line: number }
  | { state: "read"; zone: string; line: number; via: string; definedAt: string }
  | { state: "unresolved"; identifier: string; definitions: number; line: number };

export interface ScanResult {
  files: string[];
  calls: ScheduledCall[];
  offenders: string[];
  unresolved: string[];
  undeclared: string[];
  overruns: string[];
  neverFires: string[];
  displayZone: DisplayZone;
  zoneDisagreements: string[];
}

export interface GapWalk {
  worstMinutes: number;
  fires: number;
  /**
   * Set when the walk was given a zone and could not read it. The walk fails closed rather than
   * measuring a gap on a clock it does not have: `worstMinutes` is 0 on this arm and the caller
   * reports the zone as unresolved instead of reading the zero as a schedule that never fires.
   */
  zoneError?: string;
}

export const UNRESOLVED: symbol;
export const DISPLAY_ZONE_SITE: string;
export const DECLARATION: RegExp;
export const UNIT_MINUTES: { m: number; h: number; d: number };
export const WALK_FROM: number;
export const WALK_TO: number;

export function scanJobTimezones(root: string): ScanResult;
/** The exit code: 1 when anything was reported, 0 when the run is clean. */
export function report(
  root: string,
  out?: (line: string) => void,
  err?: (line: string) => void,
  options?: { requireDisplaySite?: boolean },
): number;
export function splitArgs(text: string, openIndex: number): string[];
export function fixedHour(cron: string): boolean;
/** Reads only the call's arguments, so a partial literal is enough. */
export function namesAClock(call: { args: string[] }): boolean;
/** `UNRESOLVED` when the timezone argument is a shape this scan cannot read, `null` when it names none. */
export function zoneOf(call: { args: string[] }): string | symbol | null;
export function isValidZone(zone: string): boolean;
/** The cron a call passes: null when the argument is not a literal, `UNRESOLVED` when it is a template. */
export function expression(call: { args: string[] }): string | symbol | null;
export function codeOnly(text: string): string;
export function displayZoneOf(root: string): DisplayZone;
export function jobFilesOnDisk(root: string): string[];
export function unreadJobFiles(root: string, read: string[]): string[];
export function declaredGap(text: string, callLine: number): number | null;
/** `zone` is the clock the schedule fires on; omitted, the walk reads the cron in UTC. */
export function gapWalk(cron: string, zone?: string | symbol | null): GapWalk;
export function parseField(raw: string, min: number, max: number): number[] | null;
export function humanGap(minutes: number): string;

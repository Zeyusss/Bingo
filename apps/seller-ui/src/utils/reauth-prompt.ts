// The password prompt behind the money routes' refusal.
//
// requireRecentReauth (packages/middleware/requireRecentReauth.ts) refuses a withdrawal, a
// payout destination add or edit, a cancellation, the delivery step and the COD write-off until
// this session has proved the password within the last fifteen minutes for that class of
// action, answering 403 REAUTH_REQUIRED with the class in the body. The way through
// already exists on the server: POST /re-auth-seller (reAuthSeller in
// apps/auth-service/src/controllers/auth/password.ts) checks the current password and
// records the per-session marker the guard reads.
//
// What was missing was a way for the seller to answer that refusal. It is opened here, from
// the axios interceptor, rather than from the three screens that can hit it: a money route
// added later is covered without anyone remembering to wire a screen, and the seller answers
// wherever the refusal lands instead of being sent to a page that does not exist.

export type ReauthPromptState = {
  open: boolean;
  reason: string | null;
  /** The class of action the refusal was about, as the guard named it. */
  scope: string | null;
};

let state: ReauthPromptState = { open: false, reason: null, scope: null };
const listeners = new Set<(next: ReauthPromptState) => void>();
let waiters: Array<(confirmed: boolean) => void> = [];

const publish = (next: ReauthPromptState): void => {
  state = next;
  listeners.forEach((listener) => listener(state));
};

/** The prompt subscribes; everything else only asks. */
export const subscribeReauthPrompt = (
  listener: (next: ReauthPromptState) => void,
): (() => void) => {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
};

/** Is this the refusal a money route gives when the session has not proved the password? */
export const isReauthRequired = (error: any): boolean =>
  error?.response?.status === 403 && error?.response?.data?.code === "REAUTH_REQUIRED";

/** The refusal's own sentence, so the prompt repeats what the route said rather than guessing. */
export const reauthReasonOf = (error: any): string | null => {
  const message = error?.response?.data?.message;
  return typeof message === "string" && message.trim() ? message.trim() : null;
};

/**
 * The class of action the refusal was about.
 *
 * The guard puts it in the 403 (`scope`), and it is what the confirmation has to be recorded
 * for: one marker per class, so a confirmation made for one action does not unlock another.
 * Passed through as the server sent it rather than checked against a list here - the list is
 * the server's, and a client that second-guessed it would either drop a class the server knows
 * or invent one it does not. The prompt's copy falls back to a sentence that is true for every
 * class when this is missing or unfamiliar.
 */
export const reauthScopeOf = (error: any): string | null => {
  const scope = error?.response?.data?.scope;
  return typeof scope === "string" && scope.trim() ? scope.trim() : null;
};

/**
 * Take the one replay this request gets.
 *
 * A second 403 after a successful confirmation is a real refusal - a different rule, or a
 * marker that did not stick - and must reach the caller instead of prompting again. The flag
 * lives on the request, so the replay is per request and not per prompt.
 */
export const claimReauthReplay = (error: any, request: any): boolean => {
  if (!isReauthRequired(error) || !request || request._reauthRetry) return false;
  request._reauthRetry = true;
  return true;
};

/**
 * Ask the seller for the password, once, however many requests are refused at the same
 * moment. Every caller gets the same answer, so three money calls behind one prompt do not
 * become three prompts.
 */
export const requestReauth = (
  reason?: string | null,
  scope?: string | null,
): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    waiters.push(resolve);
    // The first refusal's reason and class win: a prompt already open is asking for one
    // confirmation, and a second class refused behind it opens its own prompt when its replay
    // is refused again rather than being folded into this one.
    if (!state.open) publish({ open: true, reason: reason ?? null, scope: scope ?? null });
  });

/** The prompt's answer. Nothing else settles a pending ask. */
export const settleReauth = (confirmed: boolean): void => {
  const settled = waiters;
  waiters = [];
  publish({ open: false, reason: null, scope: null });
  settled.forEach((resolve) => resolve(confirmed));
};

/** Read-only view, for the interceptor's own checks and for a spec. */
export const reauthPromptIsOpen = (): boolean => state.open;

/**
 * The seller answered the prompt by declining.
 *
 * A refusal the prompt has already answered is not an error to report: the page that made
 * the call must not put the route's sentence in a toast beside the prompt the seller just
 * dismissed. Marked on the rejected error so every caller can tell this refusal from one
 * the seller never saw, without reading the prompt's state after the fact.
 */
const DECLINED = "__reauthDeclined";

export const markReauthDeclined = (error: any): void => {
  if (error && typeof error === "object") error[DECLINED] = true;
};

export const reauthWasDeclined = (error: any): boolean => Boolean(error?.[DECLINED]);

// The password prompt behind the money routes' refusal.
//
// requireRecentReauth (packages/middleware/requireRecentReauth.ts) refuses a withdrawal, a
// payout destination add or edit, and a cancellation until this session has proved the
// password within the last fifteen minutes, answering 403 REAUTH_REQUIRED. The way through
// already exists on the server: POST /re-auth-seller (reAuthSeller in
// apps/auth-service/src/controllers/auth/password.ts) checks the current password and
// records the per-session marker the guard reads.
//
// What was missing was a way for the seller to answer that refusal. It is opened here, from
// the axios interceptor, rather than from the three screens that can hit it: a money route
// added later is covered without anyone remembering to wire a screen, and the seller answers
// wherever the refusal lands instead of being sent to a page that does not exist.

export type ReauthPromptState = { open: boolean; reason: string | null };

let state: ReauthPromptState = { open: false, reason: null };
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
export const requestReauth = (reason?: string | null): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    waiters.push(resolve);
    if (!state.open) publish({ open: true, reason: reason ?? null });
  });

/** The prompt's answer. Nothing else settles a pending ask. */
export const settleReauth = (confirmed: boolean): void => {
  const settled = waiters;
  waiters = [];
  publish({ open: false, reason: null });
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

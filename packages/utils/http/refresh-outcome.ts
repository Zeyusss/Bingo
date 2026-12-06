// What a failed token refresh means for the signed-in person.
//
// The three clients (user-ui, seller-ui, admin-ui) used to sign the person out on
// ANY failure of the refresh call. A 500, a gateway timeout or a dropped
// connection says nothing about the session: the server did not answer the
// question. Signing out on it logs someone out mid-task over a blip, and the
// refresh cookie is still in the jar, so the sign-out does not even hold.
//
// The rule is to decide by what the server answered, not by whether the call
// threw. The refresh endpoint refuses with 400 (no refresh cookie) or 401
// (invalid, expired, revoked, or SESSION_STALE). Those, and only those, end the
// session. Anything else keeps it and lets the original request fail on its own.
const REFUSAL_STATUSES = [400, 401];

export const refreshWasRefused = (refreshError: unknown): boolean => {
  const status = (refreshError as { response?: { status?: unknown } } | null)
    ?.response?.status;
  return typeof status === "number" && REFUSAL_STATUSES.includes(status);
};

// One non-refusal needs more than silence. A 403 from the refresh is the CSRF
// guard refusing the call, not the session ending: the refresh cookie is valid
// and the person is genuinely signed in, so signing them out would be wrong. But
// if nothing says so, every request 401s, every refresh 403s, nothing is cleared
// and nothing is shown - a dead end rather than a wait. This is the sentence the
// clients show for it, and the action it names is a reload, because the CSRF
// cookie the browser could not read is reissued on a fresh document load.
export const refreshRecoveryMessage = (refreshError: unknown): string | null => {
  const status = (refreshError as { response?: { status?: unknown } } | null)
    ?.response?.status;
  if (status !== 403) return null;
  return "This browser blocked the session refresh. Reload the page to continue.";
};

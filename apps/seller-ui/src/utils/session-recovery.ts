// The session-recovery notice is a state, not an event.
//
// When the token refresh comes back 403 the CSRF guard refused the call, not the
// session: the seller is still signed in, the refresh cookie is valid, and every
// request keeps 401ing until a fresh document load reissues the cookie the browser
// could not read. That condition lasts until the page reloads. It used to be said
// with a four-second toast, so the sentence was gone while the problem was not, and
// the seller was left with a dashboard that quietly failed every request (row 308).
//
// So the sentence lives here, outside React, until something clears it: a refresh
// that works (the interceptor clears it), or the reload the banner offers. The
// banner subscribes; nothing in this module knows about timers.
let notice: string | null = null;
const listeners = new Set<(message: string | null) => void>();

export const sessionRecoveryNotice = (): string | null => notice;

export const setSessionRecoveryNotice = (message: string | null): void => {
  // The same sentence again is not news: every request behind a broken refresh
  // raises it, and a re-render per failing request would be a loop.
  if (notice === message) return;
  notice = message;
  listeners.forEach((listener) => listener(notice));
};

export const clearSessionRecoveryNotice = (): void => setSessionRecoveryNotice(null);

export const subscribeToSessionRecovery = (
  listener: (message: string | null) => void,
): (() => void) => {
  listeners.add(listener);
  // Subscribing hands over the current state, so a banner that mounts after the
  // failure does not wait for the next one to show it.
  listener(notice);
  return () => {
    listeners.delete(listener);
  };
};

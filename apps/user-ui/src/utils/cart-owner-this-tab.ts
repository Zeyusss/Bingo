// Which buyer's cart this tab has actually loaded.
//
// `cartOwnerId` in the store is persisted and only cleared when the session is, and the session is
// only cleared on a refused refresh *on a protected route* - so on a shared browser it can name the
// previous buyer. `getAuthenticatedCart` treats the id as a truthiness gate, never a comparison, so
// handing it a stale owner returns that owner's cart. The floating cart button needs a fallback when
// the session read fails, and a fallback that names the wrong buyer prints one buyer's count under
// another buyer's session.
//
// So the fallback is gated on this marker: written when *this tab* loads a cart, kept in
// sessionStorage so it survives a reload in the same tab, and cleared with the session. A buyer who
// never loaded a cart in this tab gets no fallback rather than someone else's count.
//
// Cleared with the session is not the same as unable to outlive it. The three clears - the session
// clear and the two auth success handlers - are exits somebody remembered, and a session that ends
// without one of them (cookies cleared, or expiring) left the marker standing: an unsigned page then
// painted the previous buyer's count a few seconds after load. So the read is keyed to the session
// and not to the tab. The session's own signal in the browser is its CSRF cookie - set with it,
// sharing the refresh cookie's lifetime, cleared with it, and readable by script - so its absence is
// the one fact that says the session is over without a request. Presence rather than value: a
// refresh mints a new token under a session that is still valid, and keying to the value would drop
// the fallback for a signed-in buyer, which is worse than the number this closes.
//
// What presence cannot do is tell one session from another: a second tab that starts a new session
// without a login handler leaves this tab's marker live. That is the same exposure the clears left,
// not a new one - sessionStorage is per-tab, so a login in another tab never cleared this marker
// either - and closing it needs a signal this app does not have.
import { hasCsrfCookie } from "@packages/libs/auth/csrf-client";

const KEY = "cart-owner-this-tab";

export const rememberCartOwnerThisTab = (id: string): void => {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(KEY, id);
  } catch {
    /* a tab that refuses storage simply has no fallback */
  }
};

export const forgetCartOwnerThisTab = (): void => {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
};

export const cartOwnerLoadedInThisTab = (): string | null => {
  if (typeof window === "undefined") return null;
  // No session, no fallback: the marker outliving its session is the whole reason this check exists.
  if (!hasCsrfCookie("user")) return null;
  try {
    return window.sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
};

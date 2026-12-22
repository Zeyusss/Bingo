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
  try {
    return window.sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
};

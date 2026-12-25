// Browser half of the double-submit CSRF token (row 297). The server half is
// packages/middleware/csrf.ts; the two agree on the header name, the cookie names
// and the failure code, which is why they live beside each other.
//
// The client never invents a token: it copies the one the server set as a
// readable cookie on login, on refresh and on every logged-in-* read. When the
// cookie is missing (a cold tab that has a session but never made a read), the
// first refused request comes back 403 CSRF_TOKEN_MISSING with the cookie set on
// it, and the retry below picks that up.
//
// One retry, never a loop: a second refusal is the caller's error to show. And a
// CSRF refusal is never a sign-out - it says nothing about the session.

export const CSRF_HEADER = "x-csrf-token";
export const CSRF_FAILURE_CODE = "CSRF_TOKEN_MISSING";

export const CSRF_COOKIE_BY_ROLE = {
  user: "csrf_token",
  seller: "seller_csrf_token",
  admin: "admin_csrf_token",
} as const;

export type CsrfClientRole = keyof typeof CSRF_COOKIE_BY_ROLE;

const STATE_CHANGING = new Set(["post", "put", "patch", "delete"]);

// globalThis rather than `document`: this module is also compiled by the server
// tsconfigs, which have no DOM lib.
const readCookie = (name: string): string | null => {
  const doc = (globalThis as any).document as { cookie?: string } | undefined;
  if (!doc?.cookie) return null;
  for (const part of doc.cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
};

// The token for this app's own session, and - when this app has no session of its
// own but the browser holds another app's - that one. The fallback is what a
// shared browser needs: the admin app on a machine where a buyer is signed in
// sends no admin token, and the refresh route (anyCsrf) is presented with the
// buyer's session, so the token it must carry is the buyer's. The server still
// checks every value against the sessions the request actually presented, so
// this only decides which of the browser's own tokens goes in the header.
export const readCsrfToken = (role: CsrfClientRole): string | null => {
  const own = readCookie(CSRF_COOKIE_BY_ROLE[role]);
  if (own) return own;
  for (const other of Object.keys(CSRF_COOKIE_BY_ROLE) as CsrfClientRole[]) {
    const token = readCookie(CSRF_COOKIE_BY_ROLE[other]);
    if (token) return token;
  }
  return null;
};

/**
 * Whether this app's own session carries its CSRF cookie.
 *
 * The presence, not the value: the token is re-derived on every refresh, so anything keyed to the
 * value would see it change under a perfectly valid session. What the presence says is only that a
 * session of this app exists in this browser, which is what a marker that must not outlive its
 * session needs - the cookie is set with the session, shares the refresh cookie's lifetime and is
 * cleared with it. This reads this role's own cookie rather than `readCsrfToken`'s fallback:
 * another app's session in the same browser is not this app's session.
 */
export const hasCsrfCookie = (role: CsrfClientRole): boolean =>
  readCookie(CSRF_COOKIE_BY_ROLE[role]) !== null;

/** The header for a request, or an empty object for a read or a missing cookie. */
export const csrfHeadersFor = (
  role: CsrfClientRole,
  method?: string,
): Record<string, string> => {
  if (!STATE_CHANGING.has((method || "get").toLowerCase())) return {};
  const token = readCsrfToken(role);
  return token ? { [CSRF_HEADER]: token } : {};
};

/** Did the server refuse this for a missing or wrong CSRF token? */
export const isCsrfFailure = (error: any): boolean =>
  error?.response?.status === 403 &&
  error?.response?.data?.code === CSRF_FAILURE_CODE;

/** Run a request, and if it was refused for CSRF run it exactly once more with
 * whatever token the server just set. A second refusal propagates. */
export async function withCsrfRetry<T>(
  send: (headers: Record<string, string>) => Promise<T>,
  role: CsrfClientRole,
  method = "post",
): Promise<T> {
  try {
    return await send(csrfHeadersFor(role, method));
  } catch (error) {
    if (!isCsrfFailure(error)) throw error;
    return send(csrfHeadersFor(role, method));
  }
}

/** The fetch() shape of the same thing, for the callers that bypass axios. */
export async function csrfFetch(
  role: CsrfClientRole,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const send = () =>
    fetch(url, {
      ...init,
      headers: { ...((init.headers as Record<string, string>) || {}), ...csrfHeadersFor(role, init.method) },
    });
  const first = await send();
  if (first.status !== 403) return first;
  let code: unknown;
  try {
    code = ((await first.clone().json()) as { code?: unknown })?.code;
  } catch {
    return first;
  }
  if (code !== CSRF_FAILURE_CODE) return first;
  return send();
}

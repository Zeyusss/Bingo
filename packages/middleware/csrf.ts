import { NextFunction, Request, Response } from "express";
import {
  CSRF_COOKIE_BY_ROLE,
  CSRF_HEADER,
  REFRESH_COOKIE_BY_ROLE,
  getAuthCookieOptions,
} from "../libs/auth/cookie-options";
import { csrfTokenForVerifiedRefreshToken, safeEqual } from "../libs/auth/csrf";

// Row 297: double-submit CSRF check for the cookie-authenticated routes.
//
// The request must carry CSRF_HEADER, and its value must equal the HMAC of a
// refresh session the browser presented for one of `roles` (see libs/auth/csrf).
// The header is not compared to the csrf cookie: the cookie is a convenience the
// client copies from, and a planted cookie proves nothing, so the check is against
// the server's own recomputation from the signed, httpOnly refresh cookie.
//
// A missing or wrong token is a recoverable 403 {code: CSRF_TOKEN_MISSING}, never
// a 401, so no client treats it as an expired or ended session. When the browser
// does hold a valid refresh session the 403 also sets a fresh csrf cookie, which
// is how a cold tab that never saw one gets its first token; the client retries
// once. The cookie is set whatever the origin of the request: a forger who
// triggers it cannot read it.
//
// What it does not do: it does not check the refresh session is still live in the
// store (that is the auth guard's job, on the same request), and with several
// roles named it accepts a token for any of their sessions.
export type CsrfRole = keyof typeof REFRESH_COOKIE_BY_ROLE;
export const ALL_CSRF_ROLES: readonly CsrfRole[] = ["user", "seller", "admin"];

export const CSRF_FAILURE_CODE = "CSRF_TOKEN_MISSING";

const expectedTokens = (req: Request, roles: readonly CsrfRole[]) => {
  const out: { role: CsrfRole; token: string }[] = [];
  for (const role of roles) {
    const token = csrfTokenForVerifiedRefreshToken(
      req.cookies?.[REFRESH_COOKIE_BY_ROLE[role]],
      role,
    );
    if (token) out.push({ role, token });
  }
  return out;
};

const issueCookies = (req: Request, res: Response, roles: readonly CsrfRole[]) => {
  for (const { role, token } of expectedTokens(req, roles)) {
    res.cookie(CSRF_COOKIE_BY_ROLE[role], token, {
      ...getAuthCookieOptions(),
      httpOnly: false,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
  }
};

export type CsrfOptions = {
  /** For a route whose own answer to "you have no session" is the right one: when
   * the request presents no refresh session that verifies at all, let the handler
   * answer. Such a request cannot act as any identity, so there is nothing a token
   * could protect - and the handler is where the refusal clears the cookies it was
   * presented (refresh) or does nothing at all (logout). Without this a signed-out
   * browser would get a CSRF error where it used to get "no refresh token", and a
   * dead refresh cookie would never be cleared. */
  skipWhenNoSession?: boolean;
};

export const requireCsrf = (
  roles: readonly CsrfRole[] = ALL_CSRF_ROLES,
  options: CsrfOptions = {},
) =>
  (req: Request, res: Response, next: NextFunction) => {
    const sent = req.headers[CSRF_HEADER];
    const value = Array.isArray(sent) ? sent[0] : sent;
    const expected = expectedTokens(req, roles);
    if (expected.length === 0 && options.skipWhenNoSession) return next();
    let ok = false;
    if (typeof value === "string" && value) {
      // Every candidate is compared, no early exit on the first match.
      for (const e of expected) if (safeEqual(value, e.token)) ok = true;
    }
    if (ok) return next();
    issueCookies(req, res, roles);
    return res.status(403).json({
      status: "error",
      code: CSRF_FAILURE_CODE,
      message: "Missing or invalid CSRF token.",
    });
  };

/** On the logged-in-* reads: hand a session that has no token cookie its token. */
export const issueCsrfCookie = (roles: readonly CsrfRole[] = ALL_CSRF_ROLES) =>
  (req: Request, res: Response, next: NextFunction) => {
    issueCookies(req, res, roles);
    next();
  };

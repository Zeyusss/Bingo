import { Response } from "express";
import {
  ACCESS_COOKIE_BY_ROLE,
  CSRF_COOKIE_BY_ROLE,
  REFRESH_COOKIE_BY_ROLE,
  getAuthCookieOptions,
  getCsrfCookieOptions,
} from "@packages/libs/auth/cookie-options";
import { csrfTokenForRefreshToken } from "@packages/libs/auth/csrf";

type AuthRole = keyof typeof ACCESS_COOKIE_BY_ROLE;

const DEFAULT_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // 7 days

// Every auth cookie, derived from the two maps rather than written out again.
// clearAuthCookies walks this list, so a name that is set but missing here is a
// cookie logout leaves behind - and a hand-written list is exactly how that
// happens. The setters below take a role, never a name, so a set site cannot
// spell one of these differently from the guard that reads it.
export const AUTH_COOKIE_NAMES: readonly string[] = [
  ...Object.values(ACCESS_COOKIE_BY_ROLE),
  ...Object.values(REFRESH_COOKIE_BY_ROLE),
  ...Object.values(CSRF_COOKIE_BY_ROLE),
];

export const setCookie = (res: Response, name: string, value: string) => {
  res.cookie(name, value, {
    ...getAuthCookieOptions(),
    maxAge: DEFAULT_MAX_AGE,
  });
};

export const setAccessCookie = (res: Response, role: AuthRole, value: string) =>
  setCookie(res, ACCESS_COOKIE_BY_ROLE[role], value);

// The CSRF token is derived from the refresh session, so it is set wherever the
// refresh cookie is: login, seller registration, and every refresh. A refresh
// mints a new session id, so the token the old session carried stops working
// the moment this runs.
export const setRefreshCookie = (res: Response, role: AuthRole, value: string) => {
  setCookie(res, REFRESH_COOKIE_BY_ROLE[role], value);
  setCsrfCookie(res, role, value);
};

export const setCsrfCookie = (res: Response, role: AuthRole, refreshToken: string) => {
  const token = csrfTokenForRefreshToken(role, refreshToken);
  if (!token) return;
  res.cookie(CSRF_COOKIE_BY_ROLE[role], token, {
    ...getCsrfCookieOptions(),
    maxAge: DEFAULT_MAX_AGE,
  });
};

/** Clear one role's refresh cookie. A session the server has already refused is
 * a token the browser will keep presenting on every later request, and the
 * clients only redirect - none of them calls the logout endpoint - so the
 * refusal is the one place that can stop it at the source. */
export const clearRefreshCookie = (res: Response, role: AuthRole) => {
  res.clearCookie(REFRESH_COOKIE_BY_ROLE[role], getAuthCookieOptions());
};

/** Clear a refresh cookie by the name it was presented under. The refusal that
 * has no verified payload has no role to look up - the token never verified - but
 * the browser still holds the cookie it sent, so the caller passes the name. */
export const clearRefreshCookieNamed = (res: Response, name: string) => {
  res.clearCookie(name, getAuthCookieOptions());
};

/** Must match setCookie options or browsers won't clear secure cookies in production. */
export const clearAuthCookies = (res: Response) => {
  const options = getAuthCookieOptions();
  // The csrf cookie was set with its own options (it may carry a Domain), and a
  // clear that does not match the set leaves the cookie behind.
  const csrfOptions = getCsrfCookieOptions();
  for (const name of AUTH_COOKIE_NAMES) {
    const isCsrf = (Object.values(CSRF_COOKIE_BY_ROLE) as string[]).includes(name);
    res.clearCookie(name, isCsrf ? csrfOptions : options);
  }
};

export { getAuthCookieOptions };

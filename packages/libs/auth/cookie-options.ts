// Which cookie each role's refresh session lives in. Kept beside the options
// because the two halves of a cookie - its name and how it is set - have to
// agree; refresh-tokens.ts re-exports this so its own importers are unchanged.
// The role guards read it to answer "can this caller obtain that role by
// refreshing" without importing anything from an app.
export const ACCESS_COOKIE_BY_ROLE = {
  user: "access_token",
  seller: "seller_access_token",
  admin: "admin_access_token",
} as const;

// Every cookie an access token can arrive in, in the order the role guards read
// them: admin first is what makes an admin cookie the primary identity when
// several sessions are live, and the rest of the guards depend on that order.
// Exported so a reader that only needs the names cannot spell two of them by
// hand and drop the third - which is how the websocket came to refuse an admin
// session, silently.
export const ACCESS_TOKEN_COOKIE_NAMES = [
  ACCESS_COOKIE_BY_ROLE.admin,
  ACCESS_COOKIE_BY_ROLE.user,
  ACCESS_COOKIE_BY_ROLE.seller,
] as const;

export const REFRESH_COOKIE_BY_ROLE = {
  user: "refresh_token",
  seller: "seller_refresh_token",
  admin: "admin_refresh_token",
} as const;

// Row 297: the double-submit CSRF token, one cookie per role so a browser holding
// a buyer and a seller session at once carries both. Unlike the auth cookies
// these are readable by script - that is the point, the client copies the value
// into CSRF_HEADER - and they hold nothing a forger can use: the server accepts
// a value only if it equals the HMAC of a refresh session this browser presented.
export const CSRF_COOKIE_BY_ROLE = {
  user: "csrf_token",
  seller: "seller_csrf_token",
  admin: "admin_csrf_token",
} as const;

export const CSRF_HEADER = "x-csrf-token";

// The CSRF cookie is the one auth cookie a script has to read, and a cookie is
// scoped to a host, not to a site: a UI on shop.example.com cannot read a cookie
// set host-only by api.example.com. So it alone takes a Domain, from
// COOKIE_DOMAIN, and the three auth cookies stay host-only.
//
// Widening it is safe because of what the cookie holds: the server only ever
// accepts a value equal to the HMAC of a refresh session the request itself
// presents, so a sibling subdomain reading it or overwriting it gains nothing -
// it cannot mint a token, and a token it plants is refused. Without COOKIE_DOMAIN
// the cookie stays host-only, which is right when one host serves the UIs and the
// API (localhost ports, or path routing).
export function getCsrfCookieOptions() {
  const domain = (process.env.COOKIE_DOMAIN ?? "").trim();
  return {
    ...getAuthCookieOptions(),
    httpOnly: false,
    ...(domain ? { domain } : {}),
  } as const;
}

export function getAuthCookieOptions() {
  const nodeEnv = process.env.NODE_ENV || "development";
  const envSecure = process.env.COOKIE_SECURE;
  const envSameSite = process.env.COOKIE_SAME_SITE;

  const secure = envSecure === "true" || nodeEnv === "production";
  // SameSite=Lax everywhere by default: the gateway serves the APIs and the
  // apps from one site, so auth cookies never need to ride cross-site
  // requests, and Lax keeps them off cross-site POSTs (CSRF). Set
  // COOKIE_SAME_SITE=none only if a deployment genuinely splits sites.
  const sameSite = (envSameSite as "lax" | "strict" | "none") || "lax";

  return {
    httpOnly: true,
    secure,
    sameSite,
    path: "/",
  } as const;
}

// The value below reaches the cookie as-is, so three things about it are silent
// when wrong: a typo ("None" with a capital) is accepted here and dropped by
// every browser, `none` lets the auth cookie ride cross-site requests, where the
// gateway's Origin backstop is the only CSRF control left, and that backstop is
// only real if CORS_ORIGINS names the sites allowed to call the API. Returns the
// problem, or null when the value is usable.
//
// scripts/check-deploy-env.js mirrors this for a pre-deploy check that runs
// without a TypeScript toolchain; a unit test runs one table through both, so
// they cannot drift.
export function cookieSameSiteProblem(
  envSameSite: string | undefined = process.env.COOKIE_SAME_SITE,
  envSecure: string | undefined = process.env.COOKIE_SECURE,
  nodeEnv: string | undefined = process.env.NODE_ENV,
  envCorsOrigins: string | undefined = process.env.CORS_ORIGINS,
  envCookieDomain: string | undefined = process.env.COOKIE_DOMAIN,
  envSameHost: string | undefined = process.env.COOKIE_SAME_HOST,
): string | null {
  const value = (envSameSite ?? "").trim();
  const domain = (envCookieDomain ?? "").trim();
  const cors = (envCorsOrigins ?? "").trim();
  const sameHost = (envSameHost ?? "").trim() === "true";

  if (value && value !== "lax" && value !== "strict" && value !== "none") {
    return `COOKIE_SAME_SITE="${value}" is not one of lax, strict, none. The cookie carries it as-is, so every browser drops it.`;
  }
  if (value === "none" && !(envSecure === "true" || nodeEnv === "production")) {
    return "COOKIE_SAME_SITE=none needs Secure (NODE_ENV=production or COOKIE_SECURE=true); a browser rejects SameSite=None without it.";
  }
  if (value === "none" && !cors) {
    return "COOKIE_SAME_SITE=none sends the auth cookie on cross-site requests, so the gateway's Origin check is the only CSRF control left, and CORS_ORIGINS is what that check compares against. Set CORS_ORIGINS, or leave COOKIE_SAME_SITE unset (SameSite=Lax).";
  }
  // The value goes into the cookie as-is: a scheme or a path makes the browser
  // drop the attribute and the cookie with it, which is the same outage by a
  // different route. Catch the copy-paste at boot.
  if (domain && /[\/:]/.test(domain)) {
    return `COOKIE_DOMAIN="${domain}" contains a scheme or a path. It is sent verbatim as the cookie's Domain attribute, so the browser drops the cookie; use the parent domain alone, for example .example.com.`;
  }
  if (value === "none" && !domain) {
    return "COOKIE_SAME_SITE=none needs COOKIE_DOMAIN. Without a domain the CSRF cookie is host-only, so a UI on another host cannot read the token and every write fails with a CSRF 403 while reads keep working - and nothing is logged. Set COOKIE_DOMAIN to the parent domain (for example .example.com), or leave COOKIE_SAME_SITE unset (SameSite=Lax). Note that a UI on a different registrable domain cannot read this cookie at all, so the cookie-based token needs the UIs and the API on one registrable domain.";
  }
  // The split that actually happens is a UI on one subdomain calling an API on
  // another: one site, so nobody sets `none`, and the CSRF cookie is still
  // host-only on the API host and unreadable from the page. A deployment with a
  // split names its UI origins in CORS_ORIGINS, because without it the cross-origin
  // request is refused before any of this matters - so origins with no domain is the
  // split, and COOKIE_SAME_HOST=true is the opt-out for the deploy that lists
  // origins while serving the UIs from the API's own host.
  if (nodeEnv === "production" && cors && !domain && !sameHost) {
    return "CORS_ORIGINS names UI origins but COOKIE_DOMAIN is not set. If the UIs are on a different host from the API, the CSRF cookie is host-only there and the page cannot read it, so every write fails with a CSRF 403 while reads keep working. Set COOKIE_DOMAIN to the parent domain (for example .example.com), or set COOKIE_SAME_HOST=true if the UIs are served from the API's own host.";
  }
  return null;
}

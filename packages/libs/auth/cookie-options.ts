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
): string | null {
  const value = (envSameSite ?? "").trim();
  if (!value) return null;
  if (value !== "lax" && value !== "strict" && value !== "none") {
    return `COOKIE_SAME_SITE="${value}" is not one of lax, strict, none. The cookie carries it as-is, so every browser drops it.`;
  }
  if (value === "none" && !(envSecure === "true" || nodeEnv === "production")) {
    return "COOKIE_SAME_SITE=none needs Secure (NODE_ENV=production or COOKIE_SECURE=true); a browser rejects SameSite=None without it.";
  }
  if (value === "none" && !(envCorsOrigins ?? "").trim()) {
    return "COOKIE_SAME_SITE=none sends the auth cookie on cross-site requests, so the gateway's Origin check is the only CSRF control left, and CORS_ORIGINS is what that check compares against. Set CORS_ORIGINS, or leave COOKIE_SAME_SITE unset (SameSite=Lax).";
  }
  return null;
}

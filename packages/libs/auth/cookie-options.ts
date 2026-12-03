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

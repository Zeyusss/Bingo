#!/usr/bin/env node
// Pre-deploy check for the one environment setting whose wrong value is silent.
//
// COOKIE_SAME_SITE reaches the cookie as-is: a typo like "None" is accepted by
// the code and dropped by every browser, and `none` lets the auth cookie ride
// cross-site requests, which leaves the gateway's Origin backstop as the only
// CSRF control. The gateway asserts the same thing at boot (the predicate lives
// in packages/libs/auth/cookie-options.ts and apps/api-gateway/src/main.ts calls
// it next to the CORS_ORIGINS guard), so this is the early warning - it fails
// before a deploy instead of during one - and the boot guard is what cannot be
// skipped. A unit test runs one table through both, so they cannot drift.
//
// It carries one condition about CORS_ORIGINS and no more: with
// COOKIE_SAME_SITE=none the gateway's Origin check is the only CSRF control left,
// so the value it compares against has to be configured. It does not otherwise
// judge CORS_ORIGINS - parseCorsOrigins already rejects wildcards, non-URLs,
// capitals, paths and non-http protocols, and the gateway refuses to start in
// production without the value. A weaker copy here would only disagree with the
// real parser one day.
//
//     node scripts/check-deploy-env.js

const VALID_SAME_SITE = ["lax", "strict", "none"];

const sameSiteProblem = (sameSite, secure, corsOrigins, cookieDomain) => {
  const value = (sameSite ?? "").trim();
  if (!value) return null;
  if (!VALID_SAME_SITE.includes(value)) {
    return `COOKIE_SAME_SITE="${value}" is not one of ${VALID_SAME_SITE.join(", ")}. The cookie carries it as-is, so every browser drops it.`;
  }
  if (value === "none" && !secure) {
    return "COOKIE_SAME_SITE=none needs Secure (NODE_ENV=production or COOKIE_SECURE=true); a browser rejects SameSite=None without it.";
  }
  if (value === "none" && !(corsOrigins ?? "").trim()) {
    return "COOKIE_SAME_SITE=none sends the auth cookie on cross-site requests, so the gateway's Origin check is the only CSRF control left, and CORS_ORIGINS is what that check compares against. Set CORS_ORIGINS, or leave COOKIE_SAME_SITE unset (SameSite=Lax).";
  }
  // Row 297: without a Domain the CSRF cookie is host-only, so a UI on another
  // host cannot read the token and every write 403s with nothing in the logs.
  if (value === "none" && !(cookieDomain ?? "").trim()) {
    return "COOKIE_SAME_SITE=none needs COOKIE_DOMAIN. Without a domain the CSRF cookie is host-only, so a UI on another host cannot read the token and every write fails with a CSRF 403 while reads keep working - and nothing is logged. Set COOKIE_DOMAIN to the parent domain (for example .example.com), or leave COOKIE_SAME_SITE unset (SameSite=Lax).";
  }
  return null;
};

const checkDeployEnv = (env = process.env) => {
  const sameSite = (env.COOKIE_SAME_SITE ?? "").trim();
  const nodeEnv = env.NODE_ENV || "development";
  const secure = env.COOKIE_SECURE === "true" || nodeEnv === "production";
  const problem = sameSiteProblem(sameSite, secure, env.CORS_ORIGINS, env.COOKIE_DOMAIN);

  return {
    problems: problem ? [problem] : [],
    effective: { COOKIE_SAME_SITE: sameSite || "lax", secure },
  };
};

if (require.main === module) {
  const { problems, effective } = checkDeployEnv();
  console.log(`cookies: SameSite=${effective.COOKIE_SAME_SITE} Secure=${effective.secure}`);
  if (problems.length) {
    console.error(`\n${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
  }
  console.log("ok");
}

module.exports = { checkDeployEnv, sameSiteProblem, VALID_SAME_SITE };

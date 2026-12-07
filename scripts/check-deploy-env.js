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

const sameSiteProblem = (sameSite, secure, corsOrigins, cookieDomain, nodeEnv, sameHost) => {
  const value = (sameSite ?? "").trim();
  const domain = (cookieDomain ?? "").trim();
  const cors = (corsOrigins ?? "").trim();
  const optOut = (sameHost ?? "").trim() === "true";

  if (value && !VALID_SAME_SITE.includes(value)) {
    return `COOKIE_SAME_SITE="${value}" is not one of ${VALID_SAME_SITE.join(", ")}. The cookie carries it as-is, so every browser drops it.`;
  }
  if (value === "none" && !secure) {
    return "COOKIE_SAME_SITE=none needs Secure (NODE_ENV=production or COOKIE_SECURE=true); a browser rejects SameSite=None without it.";
  }
  if (value === "none" && !cors) {
    return "COOKIE_SAME_SITE=none sends the auth cookie on cross-site requests, so the gateway's Origin check is the only CSRF control left, and CORS_ORIGINS is what that check compares against. Set CORS_ORIGINS, or leave COOKIE_SAME_SITE unset (SameSite=Lax).";
  }
  if (domain && /[/:]/.test(domain)) {
    return `COOKIE_DOMAIN="${domain}" contains a scheme or a path. It is sent verbatim as the cookie's Domain attribute, so the browser drops the cookie; use the parent domain alone, for example .example.com.`;
  }
  if (value === "none" && !domain) {
    return "COOKIE_SAME_SITE=none needs COOKIE_DOMAIN. Without a domain the CSRF cookie is host-only, so a UI on another host cannot read the token and every write fails with a CSRF 403 while reads keep working - and nothing is logged. Set COOKIE_DOMAIN to the parent domain (for example .example.com), or leave COOKIE_SAME_SITE unset (SameSite=Lax). Note that a UI on a different registrable domain cannot read this cookie at all, so the cookie-based token needs the UIs and the API on one registrable domain.";
  }
  if (nodeEnv === "production" && cors && !domain && !optOut) {
    return "CORS_ORIGINS names UI origins but COOKIE_DOMAIN is not set. If the UIs are on a different host from the API, the CSRF cookie is host-only there and the page cannot read it, so every write fails with a CSRF 403 while reads keep working. Set COOKIE_DOMAIN to the parent domain (for example .example.com), or set COOKIE_SAME_HOST=true if the UIs are served from the API's own host.";
  }
  return null;
};

// Row 299: the CSRF check verifies its token with an HMAC keyed from
// REFRESH_TOKEN_SECRET, so a service that mounts it refuses to boot without the
// variable rather than 403ing every write it guards. The mount lands service by
// service, and this list grows with it; the boot refusal is what cannot be
// skipped, this is the warning that arrives before a deploy instead of during one.
const CSRF_CHECKING_SERVICES = ["auth-service", "blog-service", "seller-service", "admin-service"];

const csrfSecretProblem = (env) => {
  if ((env.REFRESH_TOKEN_SECRET ?? "").trim()) return null;
  return `REFRESH_TOKEN_SECRET is not set. The CSRF check verifies its token with an HMAC keyed from this value, so ${CSRF_CHECKING_SERVICES.join(", ")} refuse to start without it, and every write they guard fails when it is missing.`;
};

// Row 400: chatting-service refuses to start when neither KAFKA_API_KEY nor
// KAFKA_ENABLED=false is set, because that deployment has neither a broker nor a
// decision to run without one. The boot refusal is what cannot be skipped; this
// is the warning that arrives before a deploy instead of during one. It does not
// judge the key itself: an unreachable broker is a runtime failure the consumer
// reports, and a second opinion here would only disagree with the real one.
const kafkaProblem = (env) => {
  if ((env.KAFKA_ENABLED ?? "").trim() === "false") return null;
  if ((env.KAFKA_API_KEY ?? "").trim()) return null;
  return 'KAFKA_API_KEY is not set and KAFKA_ENABLED is not "false". chatting-service refuses to start in that state: it has neither a Kafka to publish to nor a decision to run without one. Set KAFKA_API_KEY (with KAFKA_API_SECRET), or set KAFKA_ENABLED=false to run without Kafka on purpose.';
};

const checkDeployEnv = (env = process.env) => {
  const sameSite = (env.COOKIE_SAME_SITE ?? "").trim();
  const nodeEnv = env.NODE_ENV || "development";
  const secure = env.COOKIE_SECURE === "true" || nodeEnv === "production";
  const problem = sameSiteProblem(sameSite, secure, env.CORS_ORIGINS, env.COOKIE_DOMAIN, nodeEnv, env.COOKIE_SAME_HOST);

  const csrf = csrfSecretProblem(env);
  const kafka = kafkaProblem(env);

  return {
    problems: [...(problem ? [problem] : []), ...(csrf ? [csrf] : []), ...(kafka ? [kafka] : [])],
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

module.exports = { checkDeployEnv, sameSiteProblem, csrfSecretProblem, VALID_SAME_SITE };

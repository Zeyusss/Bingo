// Row 169: COOKIE_SAME_SITE is passed to the cookie as-is, and with `none` the
// gateway's Origin backstop is the only CSRF control left. The gateway refuses
// to boot on a bad value; the deploy script says so earlier, and this keeps the
// two saying the same thing.
import { spawnSync } from "child_process";
import path from "path";
import { cookieSameSiteProblem } from "@packages/libs/auth/cookie-options";

const { checkDeployEnv, sameSiteProblem } = require("../../scripts/check-deploy-env");

const problemsOf = (env: Record<string, string>) => checkDeployEnv(env).problems.join("\n");

it("accepts the ordinary deploy: unset SameSite, production", () => {
  const { problems, effective } = checkDeployEnv({
    NODE_ENV: "production",
    REFRESH_TOKEN_SECRET: "secret",
    KAFKA_ENABLED: "false",
  });

  expect(problems).toEqual([]);
  expect(effective.COOKIE_SAME_SITE).toBe("lax");
  expect(effective.secure).toBe(true);
});

it("accepts SameSite=none when the deploy is genuinely cross-site and names its origins and domain", () => {
  expect(
    problemsOf({
      NODE_ENV: "production",
      COOKIE_SAME_SITE: "none",
      CORS_ORIGINS: "https://shop.example.com",
      COOKIE_DOMAIN: ".example.com",
      REFRESH_TOKEN_SECRET: "secret",
      KAFKA_ENABLED: "false",
    }),
  ).toBe("");
});

it("refuses SameSite=none without COOKIE_DOMAIN, naming both variables and what breaks", () => {
  // The CSRF cookie would be host-only, so a UI on another host could not read the
  // token: every write 403s, reads keep working, and nothing is logged.
  const problem = problemsOf({
    NODE_ENV: "production",
    COOKIE_SAME_SITE: "none",
    CORS_ORIGINS: "https://shop.example.com",
  });
  expect(problem).toContain("COOKIE_DOMAIN");
  expect(problem).toContain("COOKIE_SAME_SITE");
  expect(problem).toContain("host-only");
  expect(problem).toContain("403");
});

it("refuses SameSite=none with no CORS_ORIGINS, since the Origin check would be the only control and unconfigured", () => {
  expect(problemsOf({ NODE_ENV: "production", COOKIE_SAME_SITE: "none" })).toContain("CORS_ORIGINS");
  expect(problemsOf({ NODE_ENV: "production", COOKIE_SAME_SITE: "none", CORS_ORIGINS: "   " })).toContain("CORS_ORIGINS");
});

it("refuses SameSite=none on a deploy that is not Secure", () => {
  expect(problemsOf({ NODE_ENV: "development", COOKIE_SAME_SITE: "none" })).toContain("needs Secure");
});

it("refuses a value every browser would drop", () => {
  expect(problemsOf({ NODE_ENV: "production", COOKIE_SAME_SITE: "None" })).toContain("not one of");
});

it("exits 1 as a CLI when the environment is wrong, and 0 when it is right", () => {
  const script = path.join(__dirname, "../../scripts/check-deploy-env.js");
  const bad = spawnSync(process.execPath, [script], {
    env: { NODE_ENV: "development", COOKIE_SAME_SITE: "none" },
    encoding: "utf8",
  });
  const good = spawnSync(process.execPath, [script], {
    env: { NODE_ENV: "production", REFRESH_TOKEN_SECRET: "secret", KAFKA_ENABLED: "false" },
    encoding: "utf8",
  });

  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("needs Secure");
  expect(good.status).toBe(0);
  expect(good.stdout).toContain("ok");
});

// Row 299: the CSRF check verifies its token with an HMAC keyed from
// REFRESH_TOKEN_SECRET, and a service that mounts it refuses to boot without the
// variable. The script warns about the missing secret before the deploy instead
// of leaving the operator with a service that 403s every write.
it("refuses a deploy with no REFRESH_TOKEN_SECRET, naming the services that refuse to boot", () => {
  const problem = problemsOf({ NODE_ENV: "production" });

  expect(problem).toContain("REFRESH_TOKEN_SECRET");
  expect(problem).toContain("auth-service");
  expect(problem).toContain("blog-service");
  expect(problem).toContain("seller-service");
  expect(problem).toContain("admin-service");
});

it("takes a whitespace-only secret as missing, the same way requireEnv does", () => {
  expect(problemsOf({ NODE_ENV: "production", REFRESH_TOKEN_SECRET: "   " })).toContain("REFRESH_TOKEN_SECRET");
});

// The script runs without a TypeScript toolchain, so it mirrors the predicate
// rather than importing it. This is the guard against the two drifting apart:
// same inputs, same verdict.
describe("the deploy script and the gateway's boot guard agree", () => {
  const table: Array<{ sameSite?: string; secure?: string; nodeEnv?: string; corsOrigins?: string; cookieDomain?: string; sameHost?: string }> = [
    {},
    { sameSite: "lax" },
    { sameSite: "strict" },
    { sameSite: "none", nodeEnv: "production" },
    { sameSite: "none", nodeEnv: "production", corsOrigins: "https://shop.example.com" },
    { sameSite: "none", nodeEnv: "production", corsOrigins: "https://shop.example.com", cookieDomain: ".example.com" },
    { sameSite: "none", nodeEnv: "production", corsOrigins: "https://shop.example.com", cookieDomain: "  " },
    { sameSite: "none", nodeEnv: "production", corsOrigins: "  " },
    { sameSite: "none", secure: "true", nodeEnv: "development" },
    { sameSite: "none", secure: "true", nodeEnv: "development", corsOrigins: "https://shop.example.com" },
    { sameSite: "none", nodeEnv: "development" },
    { sameSite: "None", nodeEnv: "production" },
    { sameSite: "Lax", nodeEnv: "production" },
    { sameSite: " none ", nodeEnv: "production", corsOrigins: "https://shop.example.com", cookieDomain: ".example.com" },
    { sameSite: "", nodeEnv: "production" },
    // Row 297: the split that actually happens is Lax + CORS_ORIGINS + no domain.
    { nodeEnv: "production", corsOrigins: "https://shop.example.com" },
    { nodeEnv: "production", corsOrigins: "https://shop.example.com", cookieDomain: ".example.com" },
    { nodeEnv: "production", corsOrigins: "https://shop.example.com", sameHost: "true" },
    { nodeEnv: "development", corsOrigins: "https://shop.example.com" },
    { sameSite: "lax", nodeEnv: "production", corsOrigins: "https://shop.example.com" },
    { nodeEnv: "production", cookieDomain: "https://example.com" },
    { nodeEnv: "production", cookieDomain: ".example.com/path" },
    { nodeEnv: "production", cookieDomain: "  .example.com  " },
  ];

  it.each(table)("agrees on %j", (row) => {
    const secure = row.secure === "true" || row.nodeEnv === "production";
    const guard = cookieSameSiteProblem(row.sameSite, row.secure, row.nodeEnv, row.corsOrigins, row.cookieDomain, row.sameHost);
    const script = sameSiteProblem(row.sameSite, secure, row.corsOrigins, row.cookieDomain, row.nodeEnv, row.sameHost);

    expect(Boolean(script)).toBe(Boolean(guard));
    if (guard && script) expect(script).toBe(guard);
  });
});

// Row 400: chatting-service refuses to start when neither the Kafka key nor the
// switch is set. This is the pre-deploy warning for that refusal - a deploy that
// carries neither would take chat down at boot, and nothing in the pipeline
// would have said so.
it("refuses a deploy that sets neither KAFKA_API_KEY nor KAFKA_ENABLED=false", () => {
  const problem = problemsOf({ NODE_ENV: "production", REFRESH_TOKEN_SECRET: "secret" });

  expect(problem).toContain("KAFKA_API_KEY");
  expect(problem).toContain("KAFKA_ENABLED");
  expect(problem).toContain("refuses to start");
});

it("accepts the key, and accepts the switch instead of it", () => {
  expect(problemsOf({ NODE_ENV: "production", REFRESH_TOKEN_SECRET: "secret", KAFKA_API_KEY: "k" })).toBe("");
  expect(problemsOf({ NODE_ENV: "production", REFRESH_TOKEN_SECRET: "secret", KAFKA_ENABLED: "false" })).toBe("");
  // An empty value is the shape a mistyped variable takes, not a configured one.
  expect(problemsOf({ NODE_ENV: "production", REFRESH_TOKEN_SECRET: "secret", KAFKA_API_KEY: "  " })).toContain(
    "KAFKA_API_KEY",
  );
});

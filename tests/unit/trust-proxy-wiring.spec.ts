// The ladder in packages/utils/trust-proxy.ts is only worth anything if the
// services actually use it. A hardcoded hop count anywhere puts the rate-limit
// key back in the caller's hands: with a hop count, req.ip is the rightmost
// x-forwarded-for entry, and a request arriving straight at the service can send
// one value per attempt.
//
// Row 140 and row 210: auth-service and product-service hardcoded `1`,
// admin-service set nothing, and the limiters in all three key on the address.
// recommendation-service is the fourth: its catalogue limiter keys on the account
// and falls back to the address, and it set nothing at all until row 210.
import { readFileSync } from "fs";
import { join } from "path";

const SERVICES = [
  "apps/api-gateway/src/main.ts",
  "apps/auth-service/src/main.ts",
  "apps/product-service/src/main.ts",
  "apps/order-service/src/main.ts",
  "apps/admin-service/src/main.ts",
  "apps/recommendation-service/src/main.ts",
];

const read = (rel: string) => readFileSync(join(__dirname, "../..", rel), "utf8");

describe("every service that keys a limiter on the client address", () => {
  it.each(SERVICES)("%s reads TRUST_PROXY through parseTrustProxy", (rel) => {
    const source = read(rel);
    expect(source).toContain("parseTrustProxy(process.env.TRUST_PROXY)");
    expect(source).toContain("@packages/utils/trust-proxy");
  });

  it.each(SERVICES)("%s does not hardcode a hop count", (rel) => {
    const source = read(rel);
    expect(source).not.toMatch(/app\.set\(\s*['"]trust proxy['"]\s*,\s*\d/);
    expect(source).not.toMatch(/app\.set\(\s*['"]trust proxy['"]\s*,\s*true\b/);
  });
});

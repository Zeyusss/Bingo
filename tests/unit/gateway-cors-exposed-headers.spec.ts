// A refused request reached the seller page with its headers stripped.
//
// Measured on the live stack: the gateway answered a 429 carrying `Retry-After: 60` and the
// rate-limit family, the browser's `response.headers.get("retry-after")` was null, and the page
// fell back to "try again in a moment". Nothing was wrong with the page - CORS does not hide a
// response from JavaScript, it hides its headers, and only the safelisted ones arrive unless the
// response names the rest in Access-Control-Expose-Headers.
//
// These cases drive the real cors middleware with the options the gateway uses, so what is
// checked is that the option produces the header, not that a string appears in a file.
import cors from "cors";
import { readFileSync } from "fs";
import { join } from "path";
import { CORS_EXPOSED_HEADERS } from "../../packages/utils/cors-origins";

const ORIGIN = "http://localhost:3000";

// The options the gateway passes to cors(), minus the parts that do not bear on this header.
const gatewayCorsOptions = (overrides: Record<string, unknown> = {}) => ({
  origin: [ORIGIN],
  allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token"],
  exposedHeaders: CORS_EXPOSED_HEADERS,
  credentials: true,
  ...overrides,
});

// Runs a real GET through the middleware and returns the response headers it set.
const headersFor = (options: Record<string, unknown>): Promise<Record<string, string>> =>
  new Promise((resolve) => {
    const headers: Record<string, string> = {};
    const req: any = { method: "GET", headers: { origin: ORIGIN } };
    const res: any = {
      statusCode: 200,
      setHeader: (name: string, value: string) => {
        headers[name.toLowerCase()] = value;
      },
      getHeader: (name: string) => headers[name.toLowerCase()],
      removeHeader: (name: string) => delete headers[name.toLowerCase()],
      end: () => resolve(headers),
    };
    cors(options as any)(req, res, () => resolve(headers));
  });

const exposed = (headers: Record<string, string>) =>
  String(headers["access-control-expose-headers"] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

describe("the gateway's CORS expose list", () => {
  it("lets a page read the wait a refusal names", async () => {
    const headers = await headersFor(gatewayCorsOptions());
    // The credentialed shape is the one that matters: every UI call carries cookies.
    expect(headers["access-control-allow-credentials"]).toBe("true");
    expect(headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(exposed(headers)).toContain("Retry-After");
  });

  it("lets a page read the rate-limit family in both spellings", async () => {
    const list = exposed(await headersFor(gatewayCorsOptions()));
    // What apps/api-gateway/src/rate-limiters.ts sets, and what express-rate-limit's standard
    // headers add: a page that says "you have N left, back at T" needs both.
    for (const name of [
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "X-RateLimit-Reset",
      "RateLimit-Limit",
      "RateLimit-Remaining",
      "RateLimit-Reset",
    ]) {
      expect(list).toContain(name);
    }
  });

  it("names the headers instead of a wildcard, which a credentialed response ignores", async () => {
    const list = exposed(await headersFor(gatewayCorsOptions()));
    expect(list).not.toContain("*");
    expect(CORS_EXPOSED_HEADERS).not.toContain("*");
  });

  it("exposes nothing when the option is not passed, which is what shipped", async () => {
    const headers = await headersFor(gatewayCorsOptions({ exposedHeaders: undefined }));
    expect(headers["access-control-expose-headers"]).toBeUndefined();
  });

  it("is what the gateway's own cors block passes", () => {
    // The option above is only real if main.ts hands it to cors(); this pins the wiring the
    // middleware cannot prove on its own.
    const main = readFileSync(join(__dirname, "../../apps/api-gateway/src/main.ts"), "utf8");
    expect(main).toContain("exposedHeaders: CORS_EXPOSED_HEADERS");
    expect(main).toContain("CORS_EXPOSED_HEADERS");
  });
});

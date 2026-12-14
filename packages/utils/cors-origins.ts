// The browser origins a service accepts, read from CORS_ORIGINS.
//
// The value used to be split on commas and used as is: "a, b" kept the space
// and matched nothing, "*" silently opened a credentialed API to every site,
// and an origin with a path never matched any real Origin header. Each of
// those looked fine at boot and failed (or leaked) in the browser.
export const parseCorsOrigins = (
  raw: string | undefined,
  env: string | undefined = process.env.NODE_ENV,
  options: { requiredInProduction?: boolean } = {},
): string[] => {
  // Only the gateway insists on it in production. The other services keep
  // their localhost fallback when it is unset, so a deploy that set the value
  // on the gateway alone does not crash-loop them; they still reject a value
  // that is set but wrong.
  const unset = () => {
    if (env === "production" && options.requiredInProduction) {
      throw new Error("CORS_ORIGINS is not set. Refusing to start in production.");
    }
    return ["http://localhost:3000"];
  };

  const value = (raw ?? "").trim();
  if (!value) return unset();

  const origins = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  // " , ," is not empty: it has a non-blank character, so it got past the
  // check above, split into nothing, and came back as []. What that empty list
  // then meant depended on the caller, and both answers were wrong: the gateway
  // passed it to cors(), which refuses every cross-origin read (a deploy that
  // booted but could not serve the UIs), and the logger socket's check skipped
  // the Origin test entirely when the list was empty, which let any site open
  // an authenticated log socket. A list with no usable entries is the same
  // misconfiguration as an unset one.
  if (origins.length === 0) return unset();

  for (const entry of origins) {
    if (entry === "*") {
      throw new Error('CORS_ORIGINS must list real origins; "*" is not allowed with credentials.');
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`CORS_ORIGINS has an entry that is not a URL: "${entry}".`);
    }
    // A browser Origin header is http or https, so anything else (ftp://,
    // ws://, file://) can never match a real request and only hides a typo.
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" is not http or https; a browser Origin header never is.`,
      );
    }
    // new URL accepts "*.example.com" as a host, but no browser sends an
    // Origin with a wildcard in it, and a matching rule that tries to honour
    // one would let any subdomain in.
    if (parsed.hostname.includes("*")) {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" has a wildcard host; list each origin exactly.`,
      );
    }
    if (/^https?:\/\/[^/]*:(443|80)$/i.test(entry) && parsed.origin !== entry) {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" spells out the default port; browsers send "${parsed.origin}" without it.`,
      );
    }
    if (entry !== entry.toLowerCase() && parsed.origin === entry.toLowerCase()) {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" has capital letters; browsers send "${parsed.origin}" in lower case.`,
      );
    }
    if (parsed.origin !== entry) {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" must be an origin only (scheme, host, port), like "${parsed.origin}".`,
      );
    }
  }
  return origins;
};

// The response headers a browser client is allowed to read.
//
// CORS does not hide a response from JavaScript, it hides its headers: only the safelisted ones
// (Cache-Control, Content-Language, Content-Type, Expires, Last-Modified, Pragma) reach
// `response.headers.get(...)` unless the response names the rest in Access-Control-Expose-Headers.
// Retry-After and the rate-limit family are none of them safelisted, so until this list existed a
// refused request arrived at the page with its headers stripped: measured on the live stack, the
// gateway sent `Retry-After: 60` and the seller page's `response.headers.get("retry-after")` was
// null. Every page that wanted to say "try again in N seconds" was guessing, not just one.
//
// Named one by one rather than "*": on a credentialed response a wildcard is not honoured, so
// `*` here would look right and expose nothing.
export const CORS_EXPOSED_HEADERS = [
  // The wait a refusal names, in seconds. The one every 429 from this gateway carries.
  "Retry-After",
  // The rate-limit family the gateway's own limiter sets (apps/api-gateway/src/rate-limiters.ts),
  // so a page can say which limit it hit and when it lifts without a second round trip.
  "X-RateLimit-Limit",
  "X-RateLimit-Remaining",
  "X-RateLimit-Reset",
  // The same family in the IETF draft spelling, which express-rate-limit also emits.
  "RateLimit-Limit",
  "RateLimit-Remaining",
  "RateLimit-Reset",
  "RateLimit-Policy",
];

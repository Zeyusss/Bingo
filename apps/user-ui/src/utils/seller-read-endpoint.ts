/**
 * Where the shop page's profile read goes, and what it has to carry to get there.
 *
 * The read is issued by the storefront's own server, not by the shopper's browser:
 * the shop page is a server component, so one process reads one shop for every
 * shopper on the site. Sent through the gateway, that read is one client address
 * making every shop page view in the site, and the gateway's per-address limit on
 * /seller (200 a minute, apps/api-gateway/src/main.ts:217) becomes a ceiling on the
 * whole storefront - about three page views a second, failing as a shop that looks
 * deleted. So when the deployment gives the storefront a direct address for
 * seller-service, the read takes it and never reaches the edge.
 *
 * Both variables below are read on the server and only on the server. They carry no
 * NEXT_PUBLIC_ prefix, so Next never inlines them into a client bundle and neither
 * the address nor the token can reach a browser; a reader who sees an env read in a
 * component should not assume the browser gets it, which is the opposite of the rule
 * for NEXT_PUBLIC_SERVER_URL used on the line below.
 *
 * The address is an origin and nothing else - scheme, host, port. A path in it is
 * the dangerous shape, not the empty one: set it to the gateway's /seller mount and
 * the URL becomes <base>/seller/api/get-seller/<id>, which is a path seller-service
 * does not mount, so it answers 404 "Route not found", this page maps 404 to a shop
 * that is not there, and every shop on the site reads as deleted - permanently, with
 * no warning, because the resolver only fell back on an absent value. A correct token
 * makes it worse by authenticating the wrong address. So anything but an origin is
 * refused and the read stays on the gateway, with one warning per process.
 *
 * The direct path also needs the token: with the address set and no token the service
 * answers 403 (packages/middleware/check-internal-token.ts:41-56), which this page
 * would show as a shop that could not be loaded. Both misconfigurations degrade to
 * today's behaviour rather than breaking page views, and both say so once in the log
 * instead of once per request.
 */

export const SELLER_INTERNAL_URL_ENV = "SELLER_SERVICE_INTERNAL_URL";
export const SELLER_INTERNAL_TOKEN_ENV = "INTERNAL_SERVICE_TOKEN";

export type SellerReadEndpoint = {
  /** Absolute when the read goes direct, relative to the axios baseURL otherwise. */
  url: string;
  headers: Record<string, string>;
  /** True when the read is addressed to the service itself rather than the gateway. */
  direct: boolean;
};

/** Why a configured address cannot be used, or null when it was simply not set. */
type BaseProblem = "not-a-url" | "not-http" | "has-path";

type InternalBase =
  | { ok: true; base: string }
  | { ok: false; problem: BaseProblem | null };

const readInternalBase = (raw: string | undefined): InternalBase => {
  const value = (raw ?? "").trim();
  if (!value) return { ok: false, problem: null };

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, problem: "not-a-url" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, problem: "not-http" };
  }

  // The guard the rest of this file is about: an origin, no path, no query, no
  // fragment. "/" is the same origin and is accepted.
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, problem: "has-path" };
  }

  return { ok: true, base: parsed.origin };
};

const WARNINGS: Record<BaseProblem | "missing-token", (value: string) => string> = {
  "not-a-url": (value) =>
    `[shop page] ${SELLER_INTERNAL_URL_ENV} is set to "${value}", which is not a URL, so shop page reads keep going through the gateway. Set it to the seller-service origin, e.g. http://seller-service:6003.`,
  "not-http": (value) =>
    `[shop page] ${SELLER_INTERNAL_URL_ENV} is set to "${value}", which is not an http or https address, so shop page reads keep going through the gateway. Set it to the seller-service origin, e.g. http://seller-service:6003.`,
  "has-path": (value) =>
    `[shop page] ${SELLER_INTERNAL_URL_ENV} is set to "${value}", which carries a path, query or fragment, so shop page reads keep going through the gateway. It must be the seller-service origin only - scheme, host and port, no path: the service mounts its own routes under /api, so a path here is appended to them, the service answers 404, and this page would show every shop as not found.`,
  "missing-token": () =>
    `[shop page] ${SELLER_INTERNAL_URL_ENV} is set but ${SELLER_INTERNAL_TOKEN_ENV} is not, so shop page reads keep going through the gateway and its per-address limit stays the ceiling on them. Set both or neither.`,
};

// Once per process, not once per page view: this runs on every shop page render, and
// a misconfiguration logged a thousand times an hour is not a signal any more.
const warned = new Set<BaseProblem | "missing-token">();

const warnOnce = (
  reason: BaseProblem | "missing-token",
  value: string,
  warn: (message: string) => void,
) => {
  if (warned.has(reason)) return;
  warned.add(reason);
  warn(WARNINGS[reason](value));
};

export const resolveSellerReadEndpoint = (
  shopId: string,
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = console.warn,
): SellerReadEndpoint => {
  const configured = (env[SELLER_INTERNAL_URL_ENV] ?? "").trim();
  const token = (env[SELLER_INTERNAL_TOKEN_ENV] ?? "").trim();
  // The segment is encoded: the path is one segment, and a shop id or slug that
  // carries a slash or a space must not become two.
  const segment = encodeURIComponent(shopId);
  const viaGateway = (): SellerReadEndpoint => ({
    // Relative on purpose: axiosInstance resolves it against NEXT_PUBLIC_SERVER_URL
    // (apps/user-ui/src/utils/axiosInstance.ts:138), which is the gateway, and this
    // is the path the page has always used.
    url: `/seller/api/get-seller/${segment}`,
    headers: {},
    direct: false,
  });

  const internal = readInternalBase(configured);
  if (!internal.ok) {
    if (internal.problem) warnOnce(internal.problem, configured, warn);
    return viaGateway();
  }

  if (!token) {
    warnOnce("missing-token", configured, warn);
    return viaGateway();
  }

  return {
    // The gateway's mount is /seller and it strips that prefix before proxying
    // (apps/api-gateway/src/main.ts:361), so the service's own path has no /seller in
    // it. The direct address is the service origin.
    url: `${internal.base}/api/get-seller/${segment}`,
    headers: { "x-internal-service-token": token },
    direct: true,
  };
};

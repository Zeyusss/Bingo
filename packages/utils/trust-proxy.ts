import { isIP } from "node:net";

// One ladder for TRUST_PROXY, so every service reads the same variable the same
// way. Express accepts a hop count, "false"/"true", or a list of addresses and
// ranges.
//
// The default trusts private and loopback peers only, which covers a proxy on the
// same network and refuses to believe a header from a direct internet client.
//
// A hop count is the dangerous setting, because with it req.ip is just the
// rightmost x-forwarded-for entry and any peer that can reach the service
// directly picks its own rate-limit bucket. A range list trusts a proxy on that
// network and ignores the header from everyone else.
//
// "true" is worse and is refused outright: it trusts every hop, so req.ip is the
// leftmost entry, which is the value the client wrote. It is also the first thing
// someone writes when they want proxying to work, so it fails loudly here rather
// than silently turning every per-address limit into a per-header one.
export const parseTrustProxy = (raw: string | undefined): boolean | number | string => {
  const env = (raw || "").trim();
  if (env === "") return "loopback, linklocal, uniquelocal";
  if (/^\d+$/.test(env)) return Number(env);
  // Case-insensitive: someone writing TRUST_PROXY=TRUE is writing exactly the
  // thing the refusal below exists for, and falling through to the address-list
  // branch would match nothing and collapse the bucket in silence.
  const lower = env.toLowerCase();
  if (lower === "false") return false;
  if (lower === "true") {
    throw new Error(
      "TRUST_PROXY=true trusts every hop, so req.ip becomes the leftmost x-forwarded-for entry and any client can choose its own rate-limit bucket. Set the proxy's address or range instead, for example TRUST_PROXY=10.0.0.0/8, or a hop count if there is exactly one proxy.",
    );
  }
  return env;
};

/**
 * The client address a forwarding header carries, for a runtime with no socket to
 * check the chain against.
 *
 * Express gets this from `app.set("trust proxy", ...)`, which starts at the
 * connecting peer's own address and walks back through x-forwarded-for while the
 * peer it is on is trusted; with a hop count, req.ip is that many entries from
 * the right. A Next route handler has no peer address - the request it is given is
 * a web Request, and the socket is not part of it - so only a hop count can be
 * honoured here, and only when one is configured.
 *
 * Everything else returns null: unset (the default), "false", an address list,
 * which cannot be evaluated at all without the peer address, and "true", which
 * parseTrustProxy refuses outright. Null means this caller's address cannot be
 * established, and a limiter that needs one must fall back to something the caller
 * cannot choose rather than invent an address out of a header they wrote.
 */
export const forwardedClientAddress = (
  header: string | null | undefined,
  trust: boolean | number | string,
): string | null => {
  if (typeof trust !== "number" || !Number.isInteger(trust) || trust < 1) return null;
  const entries = String(header ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  // Fewer entries than trusted hops means the chain ends before the client, and
  // the address that would answer is the peer's own - which is not here.
  if (entries.length < trust) return null;
  const candidate = entries[entries.length - trust];
  return isIP(candidate) ? candidate : null;
};

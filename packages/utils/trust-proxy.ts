// One ladder for TRUST_PROXY, so every service reads the same variable the same
// way. Express accepts a hop count, "false"/"true", or a list of addresses and
// ranges; a hop count is the dangerous one, because with it req.ip is just the
// rightmost x-forwarded-for entry and any peer that can reach the service
// directly picks its own bucket. A range list trusts a proxy on that network and
// ignores the header from anyone else.
//
// The default trusts private and loopback peers only, which covers a proxy on the
// same network and refuses to believe a header from a direct internet client.
export const parseTrustProxy = (raw: string | undefined): boolean | number | string => {
  const env = (raw || "").trim();
  if (env === "") return "loopback, linklocal, uniquelocal";
  if (/^\d+$/.test(env)) return Number(env);
  if (env === "false") return false;
  if (env === "true") return true;
  return env;
};

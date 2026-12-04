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
  const value = (raw ?? "").trim();
  if (!value) {
    // Only the gateway insists on it in production. The other services keep
    // their localhost fallback when it is unset, so a deploy that set the
    // value on the gateway alone does not crash-loop them; they still reject a
    // value that is set but wrong.
    if (env === "production" && options.requiredInProduction) {
      throw new Error("CORS_ORIGINS is not set. Refusing to start in production.");
    }
    return ["http://localhost:3000"];
  }

  const origins = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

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

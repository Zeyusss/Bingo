// The browser origins a service accepts, read from CORS_ORIGINS.
//
// The value used to be split on commas and used as is: "a, b" kept the space
// and matched nothing, "*" silently opened a credentialed API to every site,
// and an origin with a path never matched any real Origin header. Each of
// those looked fine at boot and failed (or leaked) in the browser.
export const parseCorsOrigins = (
  raw: string | undefined,
  env: string | undefined = process.env.NODE_ENV,
): string[] => {
  const value = (raw ?? "").trim();
  if (!value) {
    if (env === "production") {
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
    if (parsed.origin !== entry) {
      throw new Error(
        `CORS_ORIGINS entry "${entry}" must be an origin only (scheme, host, port), like "${parsed.origin}".`,
      );
    }
  }
  return origins;
};

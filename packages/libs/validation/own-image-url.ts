// An image URL this app can trust: a string under the configured ImageKit
// endpoint (when one is configured), never an arbitrary address. Without an
// endpoint there is nothing trustworthy to compare against, so fail closed.
export function isOwnImageUrl(
  url: unknown,
  endpoint = process.env.IMAGEKIT_URL_ENDPOINT,
): boolean {
  if (typeof url !== "string" || url.length > 2000) return false;
  if (!endpoint) return false;
  const base = endpoint.replace(/\/+$/, "");
  return url === base || url.startsWith(base + "/");
}

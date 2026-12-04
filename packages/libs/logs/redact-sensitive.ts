const SENSITIVE_KEY_SUBSTRINGS = [
  "password",
  "newpassword",
  "otp",
  "token",
  "imagedata",
  "filename",
  "base64",
  // Upload payload keys that carry the file itself. The profile and slider
  // uploads send the photo under "image", which matched none of the substrings
  // above: "image".includes("imagedata") is false, so the whole photo went to
  // the log stream on a failed request.
  "imagebase64",
] as const;

// Exact key names, not substrings: "file" as a substring would also catch
// fileId and file_url, which are harmless ids that logs are read for.
const SENSITIVE_EXACT_KEYS = [
  "image",
  "file",
  "photo",
  "avatar",
  "cover",
  "banner",
  "picture",
] as const;

const REDACTED = "[REDACTED]";

// A value this big is a payload, not an identifier: a fileId or a URL is short,
// and a base64 image is always long. Redacting by size as well as by key means
// an upload sent under a key nobody listed (avatarFile, imageUpload, or a bare
// array of strings) is still caught.
const MAX_LOGGED_STRING_LENGTH = 8 * 1024;

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if ((SENSITIVE_EXACT_KEYS as readonly string[]).includes(lower)) return true;
  return SENSITIVE_KEY_SUBSTRINGS.some((part) => lower.includes(part));
}

/** Recursively redact sensitive keys; preserves object/array shape. */
export function deepRedactSensitive<T>(value: T): T {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => deepRedactSensitive(item)) as T;
  }

  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      result[key] = isSensitiveKey(key) ? REDACTED : deepRedactSensitive(val);
    }
    return result as T;
  }

  if (typeof value === "string" && value.length > MAX_LOGGED_STRING_LENGTH) {
    return REDACTED as unknown as T;
  }

  return value;
}

/**
 * A URL is logged whole, and an unsubscribe or reset link carries its token in
 * the query string. Redact the values of sensitive query keys and leave the
 * path alone, so the log still says which endpoint failed.
 */
export function redactUrl(url: string | undefined | null): string | undefined {
  // Path segments are not redacted, on purpose: no route carries a token in a
  // path today, and a rule for the future is cheaper than a broken link. Keep
  // tokens in query parameters.
  if (!url) return url ?? undefined;
  const [path, queryString] = url.split("?");
  if (!queryString) return url;
  const params = new URLSearchParams(queryString);
  for (const key of [...params.keys()]) {
    if (isSensitiveKey(key)) params.set(key, REDACTED);
  }
  return `${path}?${params.toString()}`;
}

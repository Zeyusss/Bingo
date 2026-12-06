import crypto from "crypto";
import * as jwt from "jsonwebtoken";

// Row 297: the double-submit CSRF token.
//
// The token is HMAC(key, role ":" jti), where jti is the id inside the refresh
// token the browser holds for that role. That id is the session: login mints one,
// every refresh mints a new one, logout and revocation delete it. So:
// - The server never stores a token, it recomputes it from the refresh cookie the
//   request carried. A cookie a forger planted fails, because the forger cannot
//   compute the HMAC without the key.
// - The session id is read server-side from the signed httpOnly refresh cookie,
//   verified against REFRESH_TOKEN_SECRET. Nothing the client sends in a body or
//   a header is ever used to pick the session; the header is only compared.
// - A refresh produces a new id, so the token issued for the old session stops
//   matching the moment the new refresh cookie is set.
//
// The key is derived from REFRESH_TOKEN_SECRET with a fixed label, so no new
// deploy variable is needed and the key is not the signing secret itself.
const keyFromEnv = (): Buffer | null => {
  const secret = process.env.REFRESH_TOKEN_SECRET;
  if (!secret) return null;
  return crypto.createHmac("sha256", secret).update("csrf-token-v1").digest();
};

export const deriveCsrfToken = (role: string, jti: string): string | null => {
  const key = keyFromEnv();
  if (!key || !role || !jti) return null;
  return crypto.createHmac("sha256", key).update(`${role}:${jti}`).digest("base64url");
};

/** The token for the session a freshly minted refresh token represents. Decodes
 * without verifying: the caller has just signed it. Request-side checks use
 * csrfTokenForVerifiedRefreshToken. */
export const csrfTokenForRefreshToken = (role: string, refreshToken: string): string | null => {
  const payload = jwt.decode(refreshToken) as { jti?: string } | null;
  return payload?.jti ? deriveCsrfToken(role, payload.jti) : null;
};

/** The token for a refresh token a browser presented: signature and expiry
 * verified first, and the role taken from the signed payload - never from the
 * cookie name, so a session moved into another role's cookie derives nothing.
 * With `expectedRole`, a payload for a different role is refused outright rather
 * than compared against that role's route. */
export const csrfTokenForVerifiedRefreshToken = (
  refreshToken: string | undefined,
  expectedRole?: string,
): string | null => {
  if (!refreshToken || !process.env.REFRESH_TOKEN_SECRET) return null;
  try {
    const payload = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET) as {
      role?: string;
      jti?: string;
    };
    if (!payload?.role || !payload?.jti) return null;
    if (expectedRole && payload.role !== expectedRole) return null;
    return deriveCsrfToken(payload.role, payload.jti);
  } catch {
    return null;
  }
};

/** Constant-time string compare. Both sides are hashed to a fixed length first so
 * a length difference neither throws nor leaks through timing. */
export const safeEqual = (a: string, b: string): boolean => {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
};

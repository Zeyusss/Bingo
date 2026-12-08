// When this browser last proved it knows the account's password.
//
// Adding or changing a payout destination is the one action that can redirect a seller's
// money, so a session alone is not enough for it: the seller re-enters the current password
// first, and this records when, per session, for fifteen minutes. That is the mechanism the
// destination routes check - not a second login, not an OTP, and not a weaker "you were here
// a moment ago" that anything can satisfy.
//
// The session is the refresh token's id. It is the same id the CSRF token is derived from
// (packages/libs/auth/csrf.ts): login mints one, every refresh mints a new one, logout and
// revocation delete it. Reading it from the signed httpOnly refresh cookie means the marker
// belongs to one browser, so a re-authentication in one tab does not unlock another device,
// and a new refresh invalidates the marker with the session it belonged to.
//
// The marker lives in Redis under a key derived from the session, with the window as its TTL.
// Nothing here stores the password, and nothing returns one: the value is a timestamp.
import * as jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";

/** How long a re-authentication counts for. The destination rules read the same number. */
export const RECENT_AUTH_TTL_SECONDS = 15 * 60;

export type SessionRef = { role: string; id: string; jti: string };

const keyFor = (session: SessionRef) =>
  `recent-auth:${session.role}:${session.id}:${session.jti}`;

/**
 * The session a refresh token names, or null when it is not a token this deployment signed.
 *
 * Signature and expiry are verified; the role and the id come from the signed payload, never
 * from the cookie's name or from the request body, so a session moved into another role's
 * cookie derives nothing.
 */
export const sessionFromRefreshToken = (
  token: string | undefined | null,
): SessionRef | null => {
  if (!token || !process.env.REFRESH_TOKEN_SECRET) return null;
  try {
    const payload = jwt.verify(token, process.env.REFRESH_TOKEN_SECRET) as {
      id?: string;
      role?: string;
      jti?: string;
    };
    if (!payload?.id || !payload?.role || !payload?.jti) return null;
    return { role: payload.role, id: payload.id, jti: payload.jti };
  } catch {
    return null;
  }
};

/** Record that this session just proved the password. Written only after a real check. */
export const recordRecentAuth = async (
  session: SessionRef,
  at: Date = new Date(),
): Promise<void> => {
  await redis.set(
    keyFor(session),
    at.toISOString(),
    "EX",
    RECENT_AUTH_TTL_SECONDS,
  );
};

/**
 * When this session last proved the password, or null when it has not.
 *
 * A Redis failure is thrown to the caller rather than answered as "no": the caller refuses
 * the action on an unknown answer, and a lookup that silently returned null would look
 * exactly like a session that never re-authenticated, which is the safe answer but a
 * confusing one to log.
 */
export const recentAuthAt = async (session: SessionRef): Promise<Date | null> => {
  const value = await redis.get(keyFor(session));
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
};

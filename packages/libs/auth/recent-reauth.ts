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

// The admin half of the same marker, for the money routes.
//
// A withdrawal decision, the record of a hand payout and a case decision are the admin
// actions that move someone's money, so a session is not enough for them either: the
// operator re-enters a code from the authenticator, and this records when, per session,
// for fifteen minutes. The key is the same refresh-session id the seller marker uses, so
// the marker belongs to one browser and a new session starts without one.
//
// The one difference from the seller marker, and it is deliberate: a refresh rotates the
// session id, so the marker is carried to the new id with its remaining life
// (carryRecentAdminMfa). Without that a refresh landing seconds after a code entry would
// silently end the window, and the operator would be asked for a code twice in a minute.
export const ADMIN_MFA_TTL_SECONDS = 15 * 60;

const adminKeyFor = (session: SessionRef) =>
  `recent-admin-mfa:${session.role}:${session.id}:${session.jti}`;

/** Written only after a code actually verified. */
export const recordRecentAdminMfa = async (
  session: SessionRef,
  at: Date = new Date(),
): Promise<void> => {
  await redis.set(adminKeyFor(session), at.toISOString(), "EX", ADMIN_MFA_TTL_SECONDS);
};

/** Throws on a Redis failure, like recentAuthAt: the caller refuses the action on an
 * unknown answer rather than treating "could not check" as "not entered". */
export const recentAdminMfaAt = async (session: SessionRef): Promise<Date | null> => {
  const value = await redis.get(adminKeyFor(session));
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
};

/** Move the marker from the session a refresh is retiring to the one it just minted,
 * keeping the time it was written and whatever life is left. Nothing is written when
 * there is no marker: a refresh is not a re-authentication. */
export const carryRecentAdminMfa = async (
  from: SessionRef,
  to: SessionRef,
): Promise<void> => {
  const ttl = await redis.ttl(adminKeyFor(from));
  if (ttl <= 0) return;
  const value = await redis.get(adminKeyFor(from));
  if (!value) return;
  await redis.set(adminKeyFor(to), value, "EX", ttl);
};

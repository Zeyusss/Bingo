import crypto from "crypto";
import * as jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";
import { markSessionsRevoked } from "@packages/libs/auth/session-revocation";
import { REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import { refreshTtlSeconds } from "@packages/libs/auth/session-ttl";

export type AuthRole = "user" | "seller" | "admin";

const keyFor = (role: string, id: string, jti: string) =>
  `refresh:${role}:${id}:${jti}`;

// The session generation goes into the token as well as the access token. Without
// it a refresh token is good for as long as its key exists, whatever has happened
// to the account since: the refresh handler mints with the account's *current*
// version, so a key that survived a password change - because a login issued it
// between the revoke's scan and the write - hands out a session the change was
// meant to end. Required, not optional: a sixth issue site that forgets it fails
// tsc instead of quietly minting a token nothing can check.
// The methods a session proved travel in the refresh token too, and the refresh handler
// copies them into the token it mints. That is what stops a session upgrading itself: a
// refresh cannot add a method the sign-in did not establish, so an admin session that
// proved a password only stays password-only until it signs in again.
//
// The TTL is per role (packages/libs/auth/session-ttl.ts): seven days for a buyer or a
// seller, twelve hours for an admin.
export const issueRefreshToken = async (
  id: string,
  role: AuthRole,
  tokenVersion: number | null | undefined,
  amr?: string[],
) => {
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    { id, role, jti, tv: Number(tokenVersion ?? 0), ...(amr && amr.length > 0 ? { amr } : {}) },
    process.env.REFRESH_TOKEN_SECRET as string,
    { expiresIn: refreshTtlSeconds(role) },
  );
  await redis.set(keyFor(role, id, jti), "1", "EX", refreshTtlSeconds(role));
  return token;
};

type RefreshPayload = { id: string; role: AuthRole; jti: string; tv?: number; amr?: string[] };

// Returns the payload only if the signature is good and the id is still live.
//
// "Not a token I signed" and "I could not ask the store" are different answers,
// and this function used to give the same one for both: the whole body sat in a
// try/catch that returned null, so a Redis error looked exactly like a dead key.
// Callers act on a dead key - the refresh route clears the cookies the browser
// presented - so one transient error there would have cleared every session on
// the site in a single request. The catch now covers only the token itself, and a
// failed lookup is thrown to the caller to answer as an outage.
export const verifyRefreshToken = async (
  token: string,
): Promise<RefreshPayload | null> => {
  let payload: Partial<RefreshPayload>;
  try {
    payload = jwt.verify(
      token,
      process.env.REFRESH_TOKEN_SECRET as string,
    ) as Partial<RefreshPayload>;
  } catch {
    // Not signed by this service, or past its seven days: a verdict on the token.
    return null;
  }
  if (!payload?.id || !payload?.role || !payload?.jti) return null;

  const live = await redis.get(keyFor(payload.role, payload.id, payload.jti));
  if (!live) return null;
  if (live === "rotated") {
    // A retired token came back. Outside a parallel-refresh race that means
    // the token was stolen, so kill every session of the account: the
    // attacker loses the chain it was minting and the real user just logs
    // in again. The race itself costs one re-login - accepted tradeoff.
    console.warn(
      `Security: rotated refresh token presented again for ${payload.role} ${payload.id}; revoking all of its sessions.`,
    );
    try {
      await revokeAllRefreshTokens(payload.role, payload.id);
    } catch (revokeError) {
      // The key is retired, so the token is refused either way and the next
      // presentation tries this again. A 500 here would only hide the refusal.
      console.warn(
        `Security: could not revoke sessions for ${payload.role} ${payload.id} after a replayed rotated token; the next presentation retries.`,
        revokeError,
      );
    }
    return null;
  }
  return payload as RefreshPayload;
};

// Called after a new token has been issued in its place. The old id stays
// marked for the rest of its natural life so a later replay is detected as
// reuse (and revokes the family) instead of passing as an unknown token.
export const retireRefreshToken = async (payload: RefreshPayload) => {
  const key = keyFor(payload.role, payload.id, payload.jti);
  const ttl = await redis.ttl(key);
  if (ttl > 0) {
    await redis.set(key, "rotated", "EX", ttl);
  }
};

// Password change or reset: every session of this account stops working.
// Access tokens live at most 15 minutes; the refresh keys are the sessions.
export const revokeAllRefreshTokens = async (role: AuthRole, id: string) => {
  // Access tokens live up to 15 more minutes and carry no session id, so an
  // open chat socket would keep working after a password change. The marker
  // lets it notice.
  await markSessionsRevoked(role, id);
  let cursor = "0";
  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      "MATCH",
      `refresh:${role}:${id}:*`,
      "COUNT",
      100,
    );
    cursor = nextCursor;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== "0");
};

// Logout: the token stops working right away.
export const revokeRefreshToken = async (token: string | undefined) => {
  if (!token) return;
  try {
    const payload = jwt.verify(
      token,
      process.env.REFRESH_TOKEN_SECRET as string,
      { ignoreExpiration: true },
    ) as Partial<RefreshPayload>;
    if (!payload?.id || !payload?.role || !payload?.jti) return;
    await redis.del(keyFor(payload.role, payload.id, payload.jti));

    // Logging out one device must not kill the sockets of another. Only when no
    // session of this account is left does the marker go down.
    const remaining = await hasLiveRefreshTokens(payload.role, payload.id);
    if (!remaining) await markSessionsRevoked(payload.role, payload.id);
  } catch {
    // not a token we issued, nothing to revoke
  }
};

// Does this account still have any live session? One small SCAN, only on
// logout, so the sockets of another device keep working.
const hasLiveRefreshTokens = async (
  role: AuthRole,
  id: string,
): Promise<boolean> => {
  let cursor = "0";
  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      "MATCH",
      `refresh:${role}:${id}:*`,
      "COUNT",
      100,
    );
    cursor = nextCursor;
    if (keys.length > 0) return true;
  } while (cursor !== "0");
  return false;
};

// The cookie names themselves live beside the cookie options, so the guards in
// packages/middleware can read them without importing from an app. Re-exported
// here because this module is where every existing caller imports them from.
export { REFRESH_COOKIE_BY_ROLE };

export const revokeRefreshTokensFromCookies = async (
  cookies: Record<string, string | undefined> | undefined,
) => {
  for (const name of Object.values(REFRESH_COOKIE_BY_ROLE)) {
    await revokeRefreshToken(cookies?.[name]);
  }
};

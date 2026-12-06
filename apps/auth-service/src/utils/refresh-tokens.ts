import crypto from "crypto";
import * as jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";
import { markSessionsRevoked } from "@packages/libs/auth/session-revocation";
import { REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";

export type AuthRole = "user" | "seller" | "admin";

const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;

const keyFor = (role: string, id: string, jti: string) =>
  `refresh:${role}:${id}:${jti}`;

// The session generation goes into the token as well as the access token. Without
// it a refresh token is good for as long as its key exists, whatever has happened
// to the account since: the refresh handler mints with the account's *current*
// version, so a key that survived a password change - because a login issued it
// between the revoke's scan and the write - hands out a session the change was
// meant to end. Required, not optional: a sixth issue site that forgets it fails
// tsc instead of quietly minting a token nothing can check.
export const issueRefreshToken = async (
  id: string,
  role: AuthRole,
  tokenVersion: number | null | undefined,
) => {
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    { id, role, jti, tv: Number(tokenVersion ?? 0) },
    process.env.REFRESH_TOKEN_SECRET as string,
    { expiresIn: "7d" },
  );
  await redis.set(keyFor(role, id, jti), "1", "EX", REFRESH_TTL_SECONDS);
  return token;
};

type RefreshPayload = { id: string; role: AuthRole; jti: string; tv?: number };

// Returns the payload only if the signature is good and the id is still live.
export const verifyRefreshToken = async (
  token: string,
): Promise<RefreshPayload | null> => {
  try {
    const payload = jwt.verify(
      token,
      process.env.REFRESH_TOKEN_SECRET as string,
    ) as Partial<RefreshPayload>;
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
      await revokeAllRefreshTokens(payload.role, payload.id);
      return null;
    }
    return payload as RefreshPayload;
  } catch {
    return null;
  }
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

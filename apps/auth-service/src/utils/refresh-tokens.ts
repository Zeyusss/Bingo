import crypto from "crypto";
import * as jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";

export type AuthRole = "user" | "seller" | "admin";

const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;
// An old token keeps working this long after it is rotated, so two tabs
// refreshing at the same moment do not log the user out. Every use of a
// rotated token is logged: outside the benign parallel-refresh case it is
// the sign of a stolen token minting fresh sessions.
const ROTATION_GRACE_SECONDS = 10;

const keyFor = (role: string, id: string, jti: string) =>
  `refresh:${role}:${id}:${jti}`;

export const issueRefreshToken = async (id: string, role: AuthRole) => {
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    { id, role, jti },
    process.env.REFRESH_TOKEN_SECRET as string,
    { expiresIn: "7d" },
  );
  await redis.set(keyFor(role, id, jti), "1", "EX", REFRESH_TTL_SECONDS);
  return token;
};

type RefreshPayload = { id: string; role: AuthRole; jti: string };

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
      console.warn(
        `Security: rotated refresh token presented again for ${payload.role} ${payload.id}; allowed only inside the ${ROTATION_GRACE_SECONDS}s grace.`,
      );
    }
    return payload as RefreshPayload;
  } catch {
    return null;
  }
};

// Called after a new token has been issued in its place.
export const retireRefreshToken = async (payload: RefreshPayload) => {
  const key = keyFor(payload.role, payload.id, payload.jti);
  const ttl = await redis.ttl(key);
  if (ttl > 0) {
    await redis.set(key, "rotated", "EX", Math.min(ttl, ROTATION_GRACE_SECONDS));
  }
};

// Password change or reset: every session of this account stops working.
// Access tokens live at most 15 minutes; the refresh keys are the sessions.
export const revokeAllRefreshTokens = async (role: AuthRole, id: string) => {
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
  } catch {
    // not a token we issued, nothing to revoke
  }
};

export const REFRESH_COOKIE_BY_ROLE: Record<AuthRole, string> = {
  user: "refresh_token",
  seller: "seller_refresh_token",
  admin: "admin_refresh_token",
};

export const revokeRefreshTokensFromCookies = async (
  cookies: Record<string, string | undefined> | undefined,
) => {
  for (const name of Object.values(REFRESH_COOKIE_BY_ROLE)) {
    await revokeRefreshToken(cookies?.[name]);
  }
};

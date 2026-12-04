import * as jwt from "jsonwebtoken";
import prisma from "@packages/libs/prisma";

// Logout only has the cookies the browser is dropping: the route has no auth
// middleware. The refresh tokens are revoked from those cookies already, but the
// access token is a stateless JWT that would keep working for the rest of its
// 15 minutes, including on the routes that check session freshness. Bumping the
// account's token version here is what makes logout end the session instead of
// ending the browser's copy of it.
//
// Other devices are not logged out: their refresh tokens are untouched, so they
// mint a new access token with the new version on their next refresh. What they
// lose is the access token already in flight on a sensitive route, which is the
// same 15-minute token a thief would be holding.
const ACCESS_COOKIES = [
  "access_token",
  "seller_access_token",
  "admin_access_token",
] as const;

export const bumpTokenVersionFromCookies = async (
  cookies: Record<string, string | undefined> | undefined,
) => {
  const secret = process.env.ACCESS_TOKEN_SECRET as string;
  const seen = new Set<string>();

  for (const name of ACCESS_COOKIES) {
    const token = cookies?.[name];
    if (!token) continue;

    let payload: { id?: string; role?: string };
    try {
      // Expired is fine: the browser is dropping this session either way, and an
      // expired token still names the account whose version has to move.
      payload = jwt.verify(token, secret, { ignoreExpiration: true }) as {
        id?: string;
        role?: string;
      };
    } catch {
      continue; // not a token we signed
    }

    if (!payload?.id || !payload?.role || seen.has(payload.id)) continue;
    seen.add(payload.id);

    try {
      if (payload.role === "seller") {
        const seller = await prisma.sellers.findUnique({
          where: { id: payload.id },
          select: { tokenVersion: true },
        });
        if (!seller) continue;
        await prisma.sellers.update({
          where: { id: payload.id },
          data: { tokenVersion: (seller.tokenVersion ?? 0) + 1 },
        });
      } else {
        const user = await prisma.users.findUnique({
          where: { id: payload.id },
          select: { tokenVersion: true },
        });
        if (!user) continue;
        await prisma.users.update({
          where: { id: payload.id },
          data: { tokenVersion: (user.tokenVersion ?? 0) + 1 },
        });
      }
    } catch {
      // Account gone or the write failed: logout still clears the cookies, and
      // the refresh token is already revoked, so the session cannot be renewed.
    }
  }
};

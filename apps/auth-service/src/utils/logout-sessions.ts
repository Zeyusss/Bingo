import * as jwt from "jsonwebtoken";
import prisma from "@packages/libs/prisma";
import { tokenVersionGuard } from "./token-version-guard";
import { ACCESS_TOKEN_COOKIE_NAMES } from "@packages/libs/auth/cookie-options";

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
// From the one map, not three literals: a cookie renamed there and spelled by
// hand here would be revoked nowhere, and logout would leave a live access
// token behind for the rest of its fifteen minutes.
const ACCESS_COOKIES = ACCESS_TOKEN_COOKIE_NAMES;

export type LogoutBumpResult = {
  // Accounts whose session generation moved: tokens issued before this moment
  // no longer work.
  bumped: number;
  // Accounts the bump was due for and could not be written for.
  failed: number;
};

export const bumpTokenVersionFromCookies = async (
  cookies: Record<string, string | undefined> | undefined,
): Promise<LogoutBumpResult> => {
  const secret = process.env.ACCESS_TOKEN_SECRET as string;
  const seen = new Set<string>();
  const result: LogoutBumpResult = { bumped: 0, failed: 0 };

  for (const name of ACCESS_COOKIES) {
    const token = cookies?.[name];
    if (!token) continue;

    let payload: { id?: string; role?: string; tv?: number };
    try {
      // Expired is fine: the browser is dropping this session either way, and an
      // expired token still names the account whose version has to move.
      payload = jwt.verify(token, secret, { ignoreExpiration: true }) as {
        id?: string;
        role?: string;
        tv?: number;
      };
    } catch {
      continue; // not a token we signed
    }

    if (!payload?.id || !payload?.role || seen.has(payload.id)) continue;
    seen.add(payload.id);

    const isSeller = payload.role === "seller";
    try {
      const row = isSeller
        ? await prisma.sellers.findUnique({
            where: { id: payload.id },
            select: { tokenVersion: true },
          })
        : await prisma.users.findUnique({
            where: { id: payload.id },
            select: { tokenVersion: true },
          });
      if (!row) continue;

      // Only the session a token belongs to may end it. A token from before the
      // account's last logout or password change is already dead, and bumping for
      // it again would let anyone holding any token ever issued for the account -
      // expired ones included, since they verify above - keep killing its live
      // sessions from anywhere, forever.
      const current = Number(row.tokenVersion ?? 0);
      if (Number(payload.tv ?? 0) !== current) continue;

      // Conditional on the version this call read: a password change or another
      // logout that moved it first wins, and this write matches nothing rather
      // than writing an older generation back over the newer one. Matching
      // nothing is not a failure here - the session it was asked to end is dead.
      // The no-version case has to match an absent field, not a null one: no
      // code writes tokenVersion except this bump, so every account that has
      // never logged out has the field missing. The guard is a pure function in
      // utils/token-version-guard.ts and its clause shape is asserted in
      // tests/unit/optional-column-filters.spec.ts, because the plain-null
      // version of it silently matched nothing and logout only ever revoked the
      // refresh token.
      const guard = tokenVersionGuard(row, current);
      const data = { tokenVersion: current + 1 };
      if (isSeller) {
        await prisma.sellers.updateMany({ where: { id: payload.id, ...guard }, data });
      } else {
        await prisma.users.updateMany({ where: { id: payload.id, ...guard }, data });
      }
      result.bumped += 1;
    } catch (error) {
      // The cookies are cleared and the refresh token is already revoked, but the
      // access token keeps working until it expires. The caller reports that
      // instead of a logout that ended nothing.
      result.failed += 1;
      console.error(
        "Logout could not end the session for",
        payload.role,
        payload.id,
        error instanceof Error ? error.message : "unknown error",
      );
    }
  }

  return result;
};

import * as jwt from "jsonwebtoken";
import prisma from "@packages/libs/prisma";
import { ACCESS_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import { adminMfaSatisfied } from "@packages/libs/auth/admin-mfa";

// The order the socket reads cookies in, and deliberately not the guards':
// chat has no admin identity, so a browser carrying both an admin and a
// buyer or seller session must stay its buyer/seller self here. The admin
// cookie is the fallback that lets the admin app's own socket - its log
// viewer - connect at all. The names come from the one map, so a renamed
// cookie is renamed here too; the spec walks every role in that map, so a
// role added without being read here fails instead of going quiet.
const SOCKET_COOKIE_ORDER = [
  ACCESS_COOKIE_BY_ROLE.user,
  ACCESS_COOKIE_BY_ROLE.seller,
  ACCESS_COOKIE_BY_ROLE.admin,
] as const;


export interface DecodedAccessToken {
  id: string;
  role: "user" | "seller" | "admin";
  // The methods the session proved, when it was minted with any (the admin second
  // factor). Absent on every token issued before that existed, which the admin branch
  // below reads as a password-only session.
  amr?: string[];
  // Seconds since the epoch, straight from the token. A long-lived connection
  // (a chat socket) needs it to know when the token it opened with expired.
  exp?: number;
  // Seconds since the epoch the token was issued, to tell a login after a
  // revocation from a token the revocation was meant to kill.
  iat?: number;
  // The account's session generation when the token was minted. Every HTTP request
  // compares it with the row (packages/middleware/isAuthenticated.ts) and this read did
  // not: a socket survived a change that ended every request, unless something had also
  // written the Redis "sessions revoked" marker - and the admin second-factor change and
  // the break-glass reset script write no marker (the script has no Redis).
  tv?: number;
}

function parseCookies(cookieHeader: string): Record<string, string> {
  return cookieHeader.split(";").reduce((acc, pair) => {
    const [key, ...val] = pair.trim().split("=");
    if (key) acc[key.trim()] = decodeURIComponent(val.join("=").trim());
    return acc;
  }, {} as Record<string, string>);
}

export function verifyAccessToken(
  cookieHeader?: string,
  authHeader?: string
): DecodedAccessToken {
  const secret = process.env.ACCESS_TOKEN_SECRET as string;

  // Every name the app sets, not two of the three. With two literals a rename
  // or a third role did not throw: the socket authenticated as nobody, so
  // presence and delivery stopped for that role and nothing was logged.
  //
  // And every candidate is *tried*, not just the first one that exists. Access
  // cookies are session cookies with no maxAge, so a browser that has logged
  // into more than one site carries an expired token for the first name and a
  // live one for a later name. Reading only the first present cookie verified
  // the stale one, `jwt.verify` threw, and the live session behind it never got
  // its turn - the admin cookie in particular was a fallback only when the
  // other two were absent, never when they were stale.
  const candidates: string[] = [];
  if (cookieHeader) {
    const cookies = parseCookies(cookieHeader);
    for (const name of SOCKET_COOKIE_ORDER) {
      const value = cookies[name];
      if (value) candidates.push(value);
    }
  }

  // A bearer token is the fallback for a client that sends no cookies at all,
  // and it stays exactly that. The header can be set by script and the cookie
  // cannot, so letting a valid bearer re-identify a browser whose cookies all
  // failed would change what the socket's authentication means: it would become
  // whatever the page's JS chose to send, for a browser that is still holding a
  // session. The cost of keeping it is real and is the price of that guarantee -
  // a webview that stores a token and sends it as a header will refuse silently
  // whenever a stale cookie is also present - and it is the right way round,
  // because the failure is a session that does not connect rather than one that
  // connects as somebody else.
  if (candidates.length === 0 && authHeader?.startsWith("Bearer ")) {
    candidates.push(authHeader.slice(7));
  }

  if (candidates.length === 0) throw new Error("No access token");

  let firstError: unknown;
  for (const candidate of candidates) {
    try {
      const decoded = jwt.verify(candidate, secret) as DecodedAccessToken;
      if (!decoded?.id || !decoded?.role) {
        firstError = firstError ?? new Error("Invalid token payload");
        continue;
      }
      return decoded;
    } catch (error) {
      // The first failure is the one worth throwing: with a single candidate -
      // every request that carries one cookie - it is the same error the caller
      // saw before, TokenExpiredError included.
      firstError = firstError ?? error;
    }
  }

  throw firstError instanceof Error ? firstError : new Error("No access token");
}

/**
 * The token's session generation against the row's.
 *
 * This is the comparison every HTTP request makes in isAuthenticated, and it was missing
 * here. A socket authenticated once and was then revalidated against the account's role,
 * blocked and deleted flags plus the Redis "sessions revoked" marker. Logout and the
 * password paths write that marker; an admin second-factor change and
 * scripts/reset-admin-2fa.mjs do not, because the script has no Redis - so a socket open at
 * the moment of a reset kept working until its access token expired. Reading the row's own
 * version needs nothing to remember to write a marker, and a socket cannot drift from the
 * requests beside it.
 *
 * The admin log stream already did this in its own revalidation
 * (apps/logger-service/src/socket-revalidation.ts, once a minute); the chat socket, which
 * also accepts an admin cookie as its fallback identity, did not.
 */
const assertSessionGeneration = (
  decoded: { tv?: number },
  tokenVersion: number | null | undefined,
): void => {
  if (Number(decoded.tv ?? 0) !== Number(tokenVersion ?? 0)) {
    throw new Error("Session has ended");
  }
};

export async function verifyAccessTokenWithDb(
  cookieHeader?: string,
  authHeader?: string
): Promise<DecodedAccessToken> {
  const decoded = verifyAccessToken(cookieHeader, authHeader);

  if (decoded.role === "admin") {
    // A demoted admin keeps a valid-looking token for its 15-minute life; the
    // websocket path trusts this check, so confirm the role in the database.
    const user = await prisma.users.findUnique({
      where: { id: decoded.id },
      select: { role: true, isDeleted: true, isBlocked: true, tokenVersion: true },
    });
    if (!user || user.isDeleted || user.isBlocked || user.role !== "admin") {
      throw new Error("Admin account is inactive or no longer an admin");
    }
    // The session the row holds comes first: it answers "is this token still live at all", and
    // a dead token's claims are irrelevant - asking whether it proved a factor does not arise
    // until it is established as live. It is also the sentence the client needs first: told to
    // fetch a code, they fetch one and only then learn the session ended.
    assertSessionGeneration(decoded, user.tokenVersion);
    // Then the second factor, the same rule the HTTP guard applies: a socket opened with an
    // admin token that never proved one is a socket carrying the log viewer's data for a
    // password-only session. The DB read above already happens on this path, so this
    // costs nothing extra.
    if (!adminMfaSatisfied(decoded.amr)) {
      throw new Error("Admin session has not proved a second factor");
    }
  } else if (decoded.role === "seller") {
    const seller = await prisma.sellers.findUnique({
      where: { id: decoded.id },
      select: { isDeleted: true, isBlocked: true, tokenVersion: true },
    });
    if (!seller || seller.isDeleted || seller.isBlocked) {
      throw new Error("Seller account is inactive or blocked");
    }
    assertSessionGeneration(decoded, seller.tokenVersion);
  } else if (decoded.role === "user") {
    const user = await prisma.users.findUnique({
      where: { id: decoded.id },
      select: { isDeleted: true, isBlocked: true, tokenVersion: true },
    });
    if (!user || user.isDeleted || user.isBlocked) {
      throw new Error("User account is inactive or blocked");
    }
    assertSessionGeneration(decoded, user.tokenVersion);
  }

  return decoded;
}

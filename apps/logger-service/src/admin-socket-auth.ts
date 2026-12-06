import * as jwt from "jsonwebtoken";
import { ACCESS_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";

type AdminLookup = (id: string) => Promise<
  {
    role?: string;
    isBlocked?: boolean;
    isDeleted?: boolean;
    tokenVersion?: number | null;
  } | null
>;

export type AdminSocketIdentity = {
  userId: string;
  // When the token itself stops being valid. The socket must not outlive it.
  tokenExpiresAtMs: number;
  // The session generation the token was issued with. A logout or a password
  // change bumps the account's; the socket is re-checked once a minute, so a
  // bumped session keeps receiving for up to that minute, not for the rest of
  // the token's life.
  tokenVersion: number;
};

const readCookie = (header: string | undefined, name: string) => {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return undefined;
};

// Only a logged in admin may watch the log stream. Returns who it is and when
// their token dies, so the connection can be re-checked later instead of
// trusting this one check forever.
export const adminSocketIdentity = async (
  headers: { cookie?: string; origin?: string },
  findUser: AdminLookup,
  allowedOrigins: string[] = [],
): Promise<AdminSocketIdentity | null> => {
  // An empty list is a misconfiguration, not "allow everything": skipping the
  // check there is what let any site open an authenticated admin socket with
  // the admin's cookie. A request with no Origin at all (a non-browser client)
  // still passes this step; it cannot carry a browser's cookie cross-site.
  if (allowedOrigins.length === 0) return null;
  if (headers.origin && !allowedOrigins.includes(headers.origin)) return null;

  const secret = process.env.ACCESS_TOKEN_SECRET;
  // The name comes from the map: a rename there has to reach this reader, and
  // a hand-spelled name here is how the admin stream would go quiet instead of
  // refusing. The name is the whole point of row 275.
  const token = readCookie(headers.cookie, ACCESS_COOKIE_BY_ROLE.admin);
  if (!secret || !token) return null;

  let payload: { id?: string; role?: string; exp?: number; tv?: number };
  try {
    payload = jwt.verify(token, secret) as {
      id?: string;
      role?: string;
      exp?: number;
      tv?: number;
    };
  } catch {
    return null;
  }
  if (!payload?.id || payload.role !== "admin") return null;

  const user = await findUser(payload.id);
  if (!user || user.role !== "admin" || user.isBlocked || user.isDeleted) {
    return null;
  }

  // A logout or a password change bumps the account's token version. A token
  // issued before that is not a session any more, whatever its signature says.
  const tokenVersion = Number(payload.tv ?? 0);
  if (tokenVersion !== Number(user.tokenVersion ?? 0)) return null;

  // Every admin access token is issued with a 15 minute expiry, so one without
  // an exp was not issued by this app: a socket that can never be revalidated
  // is not accepted at all.
  if (typeof payload.exp !== "number") return null;

  return {
    userId: payload.id,
    tokenExpiresAtMs: payload.exp * 1000,
    tokenVersion,
  };
};

export const isAdminSocketRequest = async (
  headers: { cookie?: string; origin?: string },
  findUser: AdminLookup,
  allowedOrigins: string[] = [],
) => (await adminSocketIdentity(headers, findUser, allowedOrigins)) !== null;

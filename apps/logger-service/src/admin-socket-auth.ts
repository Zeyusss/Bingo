import * as jwt from "jsonwebtoken";

type AdminLookup = (id: string) => Promise<
  { role?: string; isBlocked?: boolean; isDeleted?: boolean } | null
>;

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

// Only a logged in admin may watch the log stream.
export const isAdminSocketRequest = async (
  headers: { cookie?: string; origin?: string },
  findUser: AdminLookup,
  allowedOrigins: string[] = [],
) => {
  if (allowedOrigins.length > 0 && headers.origin) {
    if (!allowedOrigins.includes(headers.origin)) return false;
  }

  const secret = process.env.ACCESS_TOKEN_SECRET;
  const token = readCookie(headers.cookie, "admin_access_token");
  if (!secret || !token) return false;

  let payload: { id?: string; role?: string };
  try {
    payload = jwt.verify(token, secret) as { id?: string; role?: string };
  } catch {
    return false;
  }
  if (!payload?.id || payload.role !== "admin") return false;

  const user = await findUser(payload.id);
  return Boolean(
    user && user.role === "admin" && !user.isBlocked && !user.isDeleted,
  );
};

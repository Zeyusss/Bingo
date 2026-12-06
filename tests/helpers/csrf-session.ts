// A request that can actually write.
//
// The CSRF guard compares the header against a token it recomputes from the
// signed refresh cookie the browser presents, so a request with neither is not a
// browser's request - it is one no client can make. A spec that drives a guarded
// route through a real server has to send both, or it is measuring the refusal
// rather than the route.
//
// The pair is built here once so every spec sends the same shape: a refresh token
// signed with the same secret the service verifies with, and the token derived
// from its jti.
import crypto from "crypto";
import * as jwt from "jsonwebtoken";
import { CSRF_HEADER, REFRESH_COOKIE_BY_ROLE } from "../../packages/libs/auth/cookie-options";
import { csrfTokenForRefreshToken } from "../../packages/libs/auth/csrf";

const secret = (): string => {
  if (!process.env.REFRESH_TOKEN_SECRET) {
    process.env.REFRESH_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
  }
  return process.env.REFRESH_TOKEN_SECRET;
};

export const sessionFor = (role: "user" | "seller" | "admin", id = `${role}-1`) => {
  const refresh = jwt.sign({ id, role, jti: `${id}-jti`, tv: 0 }, secret(), { expiresIn: "7d" });
  const cookie = `${REFRESH_COOKIE_BY_ROLE[role]}=${refresh}`;
  const token = csrfTokenForRefreshToken(role, refresh) as string;
  return { cookie, headers: { cookie, [CSRF_HEADER]: token } };
};

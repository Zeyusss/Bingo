import jwt from "jsonwebtoken";

// The access token carries the account's token version (bumped on password
// change/reset, and on every admin second-factor change), so the sensitive routes can
// refuse a session from before it.
//
// It also carries `amr` - the authentication methods the session proved - when the
// caller has any to declare. Only the admin sign-in path sets it (docs/security/admin-2fa.md);
// every other token is the same three-claim token it always was, and a token with no
// `amr` is a password-only session as far as the admin guard is concerned.
export const signAccessToken = (
  id: string,
  role: "user" | "admin" | "seller",
  tokenVersion?: number | null,
  amr?: string[],
) =>
  jwt.sign(
    { id, role, tv: Number(tokenVersion ?? 0), ...(amr && amr.length > 0 ? { amr } : {}) },
    process.env.ACCESS_TOKEN_SECRET as string,
    { expiresIn: "15m" },
  );

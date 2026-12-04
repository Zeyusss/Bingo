import jwt from "jsonwebtoken";

// The access token carries the account's token version (bumped on password
// change/reset), so the sensitive routes can refuse a session from before it.
export const signAccessToken = (
  id: string,
  role: "user" | "admin" | "seller",
  tokenVersion?: number | null,
) =>
  jwt.sign(
    { id, role, tv: Number(tokenVersion ?? 0) },
    process.env.ACCESS_TOKEN_SECRET as string,
    { expiresIn: "15m" },
  );

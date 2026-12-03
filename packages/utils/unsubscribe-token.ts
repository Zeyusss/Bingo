import crypto from "crypto";

// One-click unsubscribe links in emails must work without a login, so the
// link carries a signed token instead of a bare user id (a bare id would let
// anyone opt out anyone else).
// Dedicated secret on purpose: sharing the internal service token would mean
// rotating it silently invalidates every link already sent, and one secret
// would be doing two jobs. Services require it at boot (requireEnv).
const SECRET = () => {
  const secret = process.env.EMAIL_UNSUBSCRIBE_SECRET;
  if (!secret) throw new Error("EMAIL_UNSUBSCRIBE_SECRET is not set");
  return secret;
};

export const unsubscribeTokenFor = (userId: string): string =>
  crypto.createHmac("sha256", SECRET()).update(`cart-emails:${userId}`).digest("hex");

export const isValidUnsubscribeToken = (userId: string, token: string): boolean => {
  if (!/^[a-f0-9]{64}$/i.test(token)) return false;
  const expected = unsubscribeTokenFor(userId).toLowerCase();
  const given = token.toLowerCase();
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

export const unsubscribeUrlFor = (userId: string): string => {
  const gateway =
    process.env.PUBLIC_API_URL ||
    process.env.NEXT_PUBLIC_SERVER_URL ||
    "http://localhost:8080";
  return `${gateway}/product/api/abandoned-cart/unsubscribe-by-link?userId=${encodeURIComponent(userId)}&token=${unsubscribeTokenFor(userId)}`;
};

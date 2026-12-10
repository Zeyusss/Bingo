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

// A token that never expires is a permanent key to someone's mailbox settings:
// it travels in a URL, and URLs end up in logs and browser history. Every token
// this app now issues carries the second it was issued and stops working after
// this window. Long enough that a link in an old email still works when the
// buyer gets round to it, short enough that a leaked one does not last.
export const UNSUBSCRIBE_TOKEN_TTL_DAYS = 180;

const TOKEN_VERSION = "v1";

// Links already sitting in inboxes carry the old pure-HMAC token, which has no
// issued-at and therefore can never expire. They keep working until this date
// so a buyer's existing email is not dead on arrival, and stop working after
// it, so the old leak has an end. Override with the env var to move the cutover.
const DEFAULT_LEGACY_CUTOVER = "2027-01-15T00:00:00Z";

const legacyCutoverMs = (): number => {
  const configured = process.env.UNSUBSCRIBE_LEGACY_TOKEN_UNTIL;
  const parsed = Date.parse(configured || DEFAULT_LEGACY_CUTOVER);
  return Number.isNaN(parsed) ? Date.parse(DEFAULT_LEGACY_CUTOVER) : parsed;
};

const sign = (userId: string, issuedAtSeconds: number): string =>
  crypto
    .createHmac("sha256", SECRET())
    .update(`cart-emails:${userId}:${issuedAtSeconds}`)
    .digest("hex");

const legacyTokenFor = (userId: string): string =>
  crypto
    .createHmac("sha256", SECRET())
    .update(`cart-emails:${userId}`)
    .digest("hex");

const sameHex = (a: string, b: string): boolean => {
  const left = new TextEncoder().encode(a.toLowerCase());
  const right = new TextEncoder().encode(b.toLowerCase());
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

export const unsubscribeTokenFor = (
  userId: string,
  issuedAtMs: number = Date.now(),
): string => {
  const issuedAt = Math.floor(issuedAtMs / 1000);
  return `${TOKEN_VERSION}.${issuedAt}.${sign(userId, issuedAt)}`;
};

// The signature, without the expiry.
//
// The unsubscribe pages describe an account's opt-out state, and that is a fact about one
// account. Reading it before the signature is verified would let anyone holding a
// well-formed id and a tampered token learn whether that account has opted out - an
// enumeration oracle, on a route with no login and no limiter. So the pages read the state
// only when this says the id is vouched for. An expired but authentic token still carries
// a trustworthy id; a tampered or unsigned one carries nothing.
export const isAuthenticUnsubscribeToken = (userId: string, token: string): boolean => {
  if (!token) return false;

  // Old links: a pure HMAC of the user id. Past the cutover it no longer works, but the
  // signature still says who the id belongs to.
  if (/^[a-f0-9]{64}$/i.test(token)) return sameHex(token, legacyTokenFor(userId));

  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return false;
  const issuedAt = Number(parts[1]);
  if (!Number.isInteger(issuedAt) || issuedAt <= 0) return false;
  return sameHex(parts[2], sign(userId, issuedAt));
};

export const isValidUnsubscribeToken = (
  userId: string,
  token: string,
  nowMs: number = Date.now(),
): boolean => {
  // Authenticity first, then the clock: a token that does not verify is invalid whatever
  // the date says, and one that verifies is still refused once it is too old.
  if (!isAuthenticUnsubscribeToken(userId, token)) return false;

  // Old links: a pure HMAC of the user id. Accepted only until the cutover.
  if (/^[a-f0-9]{64}$/i.test(token)) return nowMs < legacyCutoverMs();

  const issuedAt = Number(token.split(".")[1]);
  const ageMs = nowMs - issuedAt * 1000;
  if (ageMs > UNSUBSCRIBE_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000) return false;
  // A token dated in the future is not one this app issued.
  if (ageMs < -5 * 60 * 1000) return false;

  return true;
};

// Where the buyer's browser can reach this API. Every reminder email carries an
// unsubscribe link built from it, and there used to be a silent fallback to
// http://localhost:8080 - so a deploy that set neither variable sent every buyer a
// link to their own machine, and nothing failed until a person clicked it. A link
// that cannot work is worse than a boot failure: the boot failure happens to us.
//
// PUBLIC_API_URL first because that is the name that means it; NEXT_PUBLIC_SERVER_URL
// second because the storefront already sets it to the same host.
export const publicApiUrl = (): string => {
  const configured = (process.env.PUBLIC_API_URL || process.env.NEXT_PUBLIC_SERVER_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!configured) {
    throw new Error(
      "Neither PUBLIC_API_URL nor NEXT_PUBLIC_SERVER_URL is set, so the unsubscribe link " +
        "would point at nothing. Set the URL a buyer's browser can reach.",
    );
  }
  return configured;
};

// Called at boot by the two services that send reminder mail. Production refuses
// to start without a public URL, so the throw above is a test-time failure rather
// than a buyer's broken link; a local run without the variable still starts.
export const assertPublicApiUrlConfigured = (
  env: string | undefined = process.env.NODE_ENV,
): void => {
  if (env !== "production") return;
  publicApiUrl();
};

export const unsubscribeUrlFor = (userId: string): string => {
  const gateway = publicApiUrl();
  return `${gateway}/product/api/abandoned-cart/unsubscribe-by-link?userId=${encodeURIComponent(userId)}&token=${unsubscribeTokenFor(userId)}`;
};

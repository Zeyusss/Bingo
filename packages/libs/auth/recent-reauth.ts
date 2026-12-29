// When this browser last proved it knows the account's password.
//
// Six seller routes ask for the password back: the four that move where the money goes and the
// two order steps that move it. A session alone is not enough for any of them, so the seller
// re-enters the current password, and this records when, per session and per class, for fifteen
// minutes. That is the mechanism those routes check - not a second login, not an OTP, and not a
// weaker "you were here a moment ago" that anything can satisfy.
//
// The session is the refresh token's id. It is the same id the CSRF token is derived from
// (packages/libs/auth/csrf.ts): login mints one, every refresh mints a new one, logout and
// revocation delete it. Reading it from the signed httpOnly refresh cookie means the marker
// belongs to one browser, so a re-authentication in one tab does not unlock another device.
//
// The id rotates on every refresh, which is why the marker is not simply keyed to it and left
// there: a refresh landing seconds after the password check would end the window it had just
// been given, and the seller would be asked for the password again inside the fifteen minutes
// the screen promises. The refresh route moves the marker to the id it just minted, keeping the
// time it was written and whatever life is left (carrySessionMarkers).
//
// The marker lives in Redis under a key derived from the session, with the window as its TTL.
// Nothing here stores the password, and nothing returns one: the value is a timestamp.
import * as jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";

/** How long a re-authentication counts for. The destination rules read the same number. */
export const RECENT_AUTH_TTL_SECONDS = 15 * 60;

export type SessionRef = { role: string; id: string; jti: string };

/**
 * The two kinds of action a password re-entry can unlock.
 *
 * One marker used to cover both, so a seller who confirmed in order to mark a parcel delivered
 * held a confirmation that also redirected their payouts - and was told so, in a prompt that
 * named the payout actions. A confirmation is an assertion about one thing; the class is what
 * keeps it about that thing.
 *
 * `payout_destination` is where the money goes: adding or changing a payout destination,
 * requesting a withdrawal, cancelling one. `order_money` is the order steps that move it:
 * marking an order delivered (which starts the shop's payout) and closing one as never
 * collected (which writes off what the shop is owed). Both are money, and neither is the other:
 * redirecting a payout and asserting a parcel arrived are different assertions by the same
 * person, and one does not stand in for the other.
 *
 * A class added here is carried across a refresh by carrySessionMarkers without further work,
 * because that function loops over this list rather than naming the keys it knows.
 */
export const REAUTH_SCOPES = ["payout_destination", "order_money"] as const;

export type ReauthScope = (typeof REAUTH_SCOPES)[number];

/** Is this one of the classes above? The controller refuses a confirmation that names none. */
export const isReauthScope = (value: unknown): value is ReauthScope =>
  typeof value === "string" && (REAUTH_SCOPES as readonly string[]).includes(value);

/**
 * The key one session's marker for one class lives under.
 *
 * The class is a suffix rather than a second key space, so a key written before the split
 * (`recent-auth:{role}:{id}:{jti}`, with no suffix) matches nothing here. That is deliberate: a
 * confirmation made under the old marker was made against a prompt that named the payout
 * actions while the marker also unlocked the delivery step, so it says nothing about which
 * action the seller meant. Those markers are left to expire rather than migrated or read, and
 * the seller is asked once more - the one confirmation this cut costs.
 */
const keyFor = (session: SessionRef, scope: ReauthScope) =>
  `recent-auth:${session.role}:${session.id}:${session.jti}:${scope}`;

/**
 * The session a refresh token names, or null when it is not a token this deployment signed.
 *
 * Signature and expiry are verified; the role and the id come from the signed payload, never
 * from the cookie's name or from the request body, so a session moved into another role's
 * cookie derives nothing.
 */
export const sessionFromRefreshToken = (
  token: string | undefined | null,
): SessionRef | null => {
  if (!token || !process.env.REFRESH_TOKEN_SECRET) return null;
  try {
    const payload = jwt.verify(token, process.env.REFRESH_TOKEN_SECRET) as {
      id?: string;
      role?: string;
      jti?: string;
    };
    if (!payload?.id || !payload?.role || !payload?.jti) return null;
    return { role: payload.role, id: payload.id, jti: payload.jti };
  } catch {
    return null;
  }
};

/** Record that this session just proved the password, for one class of action. */
export const recordRecentAuth = async (
  session: SessionRef,
  scope: ReauthScope,
  at: Date = new Date(),
): Promise<void> => {
  await redis.set(
    keyFor(session, scope),
    at.toISOString(),
    "EX",
    RECENT_AUTH_TTL_SECONDS,
  );
};

/**
 * When this session last proved the password, or null when it has not.
 *
 * A Redis failure is thrown to the caller rather than answered as "no": the caller refuses
 * the action on an unknown answer, and a lookup that silently returned null would look
 * exactly like a session that never re-authenticated, which is the safe answer but a
 * confusing one to log.
 */
export const recentAuthAt = async (
  session: SessionRef,
  scope: ReauthScope,
): Promise<Date | null> => {
  const value = await redis.get(keyFor(session, scope));
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
};

// The admin half of the same marker, for the money routes.
//
// A withdrawal decision, the record of a hand payout and a case decision are the admin
// actions that move someone's money, so a session is not enough for them either: the
// operator re-enters a code from the authenticator, and this records when, per session,
// for fifteen minutes. The key is the same refresh-session id the seller marker uses, so
// the marker belongs to one browser and a new session starts without one - and it is carried
// across a refresh the same way (carrySessionMarkers), for the same reason: a refresh landing
// seconds after a code entry would otherwise end the window it had just been given.
export const ADMIN_MFA_TTL_SECONDS = 15 * 60;

const adminKeyFor = (session: SessionRef) =>
  `recent-admin-mfa:${session.role}:${session.id}:${session.jti}`;

/** Written only after a code actually verified. */
export const recordRecentAdminMfa = async (
  session: SessionRef,
  at: Date = new Date(),
): Promise<void> => {
  await redis.set(adminKeyFor(session), at.toISOString(), "EX", ADMIN_MFA_TTL_SECONDS);
};

/** Throws on a Redis failure, like recentAuthAt: the caller refuses the action on an
 * unknown answer rather than treating "could not check" as "not entered". */
export const recentAdminMfaAt = async (session: SessionRef): Promise<Date | null> => {
  const value = await redis.get(adminKeyFor(session));
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
};

/** One marker, moved. The life left is read from the key rather than recomputed from the
 * timestamp, so a carry never extends a window: a marker with four minutes left arrives with
 * four minutes left, and one that has already expired is not resurrected. */
const carryKey = async (fromKey: string, toKey: string): Promise<void> => {
  const ttl = await redis.ttl(fromKey);
  if (ttl <= 0) return;
  const value = await redis.get(fromKey);
  if (!value) return;
  await redis.set(toKey, value, "EX", ttl);
};

/**
 * Move every marker this session carries from the id a refresh is retiring to the one it just
 * minted, keeping the time each was written and whatever life is left. Nothing is written when
 * there is no marker: a refresh is not a re-authentication.
 *
 * One helper for both halves, not one per role. The seller's password re-entry and the admin's
 * code are the same mechanism on the same key shape, and a carry that existed for only one of
 * them is how the seller came to be asked for a password seconds after proving it.
 */
export const carrySessionMarkers = async (
  from: SessionRef,
  to: SessionRef,
): Promise<void> => {
  // Every class, from the list rather than from a set of keys written out here: a class added
  // to REAUTH_SCOPES is carried without this function changing, and a class dropped from the
  // loop would lose its marker on the next refresh - a seller asked for the password seconds
  // after proving it, which is the failure the carry exists to prevent.
  for (const scope of REAUTH_SCOPES) {
    await carryKey(keyFor(from, scope), keyFor(to, scope));
  }
  await carryKey(adminKeyFor(from), adminKeyFor(to));
};

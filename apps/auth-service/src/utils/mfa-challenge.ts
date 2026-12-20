import crypto from "crypto";
import * as jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";

// The short-lived proof that a password was just checked, and what it is allowed to do.
//
// The admin sign-in is two steps (docs/security/admin-2fa.md): the password, then a code.
// Between them the browser holds this challenge - not a session. It is a JWT signed with a
// key derived from ACCESS_TOKEN_SECRET, in an httpOnly cookie, carrying the account, the
// purpose ("verify" an existing factor, or "enrol" the first one), the account's token
// version and a session id. The id must exist in Redis, which is what makes the challenge
// single-use: it is deleted the moment a code is accepted, and a challenge that has been
// answered cannot be answered again.
//
// Three properties that are easy to lose and are the point of the design:
//
//   - a challenge is not a session. Nothing in the guard chain reads it, and no route
//     accepts it except the four that exist to turn it into one.
//   - a password change kills every outstanding challenge, because the version it carries
//     is compared with the row's before a code is looked at.
//   - five wrong codes retire the challenge. A six-digit code with a million values and
//     five attempts per password entry is not worth guessing at.
export type MfaChallengePurpose = "verify" | "enrol";

export const MFA_CHALLENGE_TTL_SECONDS: Record<MfaChallengePurpose, number> = {
  verify: 5 * 60,
  enrol: 10 * 60,
};

/** Wrong codes a single challenge survives before it is retired. */
export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;

export type MfaChallenge = {
  sub: string;
  purpose: MfaChallengePurpose;
  tv: number;
  jti: string;
};

const challengeKey = (jti: string) => `admin-mfa-challenge:${jti}`;
const failureKey = (jti: string) => `admin-mfa-challenge-fails:${jti}`;

/** The signing key, derived from the access secret so no deploy variable is added: the
 * holder of that secret can already mint an admin token, so this widens nothing. */
const challengeSecret = (): string => {
  const secret = process.env.ACCESS_TOKEN_SECRET;
  if (!secret) throw new Error("ACCESS_TOKEN_SECRET is missing, so no admin challenge can be signed");
  return crypto
    .createHmac("sha256", secret)
    .update("bingo/admin-mfa-challenge/v1")
    .digest("base64url");
};

export const issueMfaChallenge = async (input: {
  userId: string;
  purpose: MfaChallengePurpose;
  tokenVersion: number;
}): Promise<string> => {
  const jti = crypto.randomUUID();
  const ttl = MFA_CHALLENGE_TTL_SECONDS[input.purpose];
  const token = jwt.sign(
    { sub: input.userId, purpose: input.purpose, tv: input.tokenVersion, jti },
    challengeSecret(),
    { expiresIn: ttl },
  );
  await redis.set(challengeKey(jti), "1", "EX", ttl);
  return token;
};

/**
 * The challenge behind this cookie, or null.
 *
 * Null covers every refusal - not signed by this deployment, expired, the wrong purpose,
 * deleted because it was answered, or absent from the store - because the caller's answer
 * to all of them is the same: sign in again. A token that verifies but whose key is gone is
 * a replayed challenge, and it must not be usable.
 */
export const readMfaChallenge = async (
  token: string | undefined | null,
  purpose: MfaChallengePurpose,
): Promise<MfaChallenge | null> => {
  if (!token) return null;
  let payload: Partial<MfaChallenge>;
  try {
    payload = jwt.verify(token, challengeSecret()) as Partial<MfaChallenge>;
  } catch {
    return null;
  }
  if (!payload?.sub || !payload?.jti || payload.purpose !== purpose) return null;
  const live = await redis.get(challengeKey(payload.jti));
  if (!live) return null;
  return { sub: payload.sub, purpose, tv: Number(payload.tv ?? 0), jti: payload.jti };
};

/**
 * Count one wrong code against this challenge.
 *
 * The answer is "is this still a wrong-code answer, or is the challenge gone?". The fifth
 * wrong code is still answered as a wrong code - the operator typed five wrong codes and
 * should be told that, not "your sign-in timed out" - and it retires the challenge on its
 * way out, so the sixth attempt finds nothing to answer.
 */
export const countMfaChallengeFailure = async (jti: string, ttlSeconds: number): Promise<boolean> => {
  const failures = await redis.incr(failureKey(jti));
  if (failures === 1) await redis.expire(failureKey(jti), ttlSeconds);
  if (failures >= MFA_CHALLENGE_MAX_ATTEMPTS) {
    await clearMfaChallenge(jti);
    return false;
  }
  return true;
};

export const clearMfaChallenge = async (jti: string): Promise<void> => {
  await redis.del(challengeKey(jti));
  await redis.del(failureKey(jti));
};

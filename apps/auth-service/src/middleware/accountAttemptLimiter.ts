import crypto from "crypto";
import { NextFunction, Request, Response } from "express";
import redis from "@packages/libs/redis";
import { normaliseEmail } from "@packages/utils/email";

// The per-IP limiters cap one address. They say nothing about an account: a
// thousand addresses each get their own allowance against the same email, so
// the per-IP limit only decides how wide an attack has to be, not how many
// guesses an account can take. This adds a counter per account on top of them.
//
// It is a delay, not a lock, on purpose. A hard lock keyed by email is a cheap
// targeted lockout: anyone who can guess an address could keep its owner out,
// which is the same trap the OTP throttles avoid by keying on the client
// address. A capped delay takes almost everything from an attacker and costs
// the real owner a minute.
//
// Five free failures; the sixth opens a 2s window; the seventh is refused.
const FREE_ATTEMPTS = 5;
const MAX_DELAY_SECONDS = 60;
const COUNTER_TTL_SECONDS = 15 * 60;

// The address never lands in a Redis key: keys show up in MONITOR, in dumps and
// in anyone's debugging, and a keyed email is a list of who tried to log in.
const accountKey = (email: string) =>
  crypto.createHash("sha256").update(normaliseEmail(email)).digest("hex");

const countKey = (key: string) => `login_fail:${key}`;
const delayKey = (key: string) => `login_delay:${key}`;

// 2s, 4s, 8s ... capped. At the cap one account accepts one guess a minute
// however many addresses the attacker has, and the owner waits a minute.
const delayFor = (failures: number) =>
  Math.min(2 ** Math.max(1, failures - FREE_ATTEMPTS), MAX_DELAY_SECONDS);

/**
 * INCR and its expiry in one script, so the counter cannot exist without a TTL.
 * As two commands a crash or a dropped connection between them left a counter
 * that never expired, and the account stayed in escalating delay from then on.
 * The TTL check also repairs a counter that lost its expiry some other way.
 */
export const COUNT_FAILURE_SCRIPT = `
local failures = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return failures
`;

/**
 * Opens the delay window only if the one already open is shorter. Requests can
 * arrive out of order, so a failure counted late must not replace a longer
 * window with the shorter one its own count would earn.
 */
export const OPEN_LONGEST_WINDOW_SCRIPT = `
local current = redis.call('TTL', KEYS[1])
if current < tonumber(ARGV[1]) then
  redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])
  return 1
end
return 0
`;

/**
 * Gives the counter an expiry only when it has none. A script that errors after
 * its INCR has already applied leaves the counter without a TTL, and Redis does
 * not roll a script back; a counter that still has one keeps the window it was
 * given, and an outage does not push the fifteen minutes out again.
 */
export const REPAIR_COUNTER_TTL_SCRIPT = `
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  return redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return 0
`;

/**
 * Counts one failed login for this address and, past the free attempts, opens a
 * delay window for it. Called for addresses with no account as well, so the
 * window cannot be used to tell real accounts from invented ones. Never throws:
 * Redis being down must not take the login route with it.
 */
export const recordAccountFailure = async (email: unknown) => {
  if (typeof email !== "string" || !email.trim()) return;
  try {
    const key = accountKey(email);
    const failures = Number(
      await redis.eval(
        COUNT_FAILURE_SCRIPT,
        1,
        countKey(key),
        COUNTER_TTL_SECONDS,
      ),
    );
    if (failures > FREE_ATTEMPTS) {
      await redis.eval(
        OPEN_LONGEST_WINDOW_SCRIPT,
        1,
        delayKey(key),
        delayFor(failures),
      );
    }
  } catch {
    // Best effort: repair a counter that was left without an expiry, then fall
    // through to the per-IP limiter. A counter that still has one is untouched.
    try {
      await redis.eval(
        REPAIR_COUNTER_TTL_SCRIPT,
        1,
        countKey(accountKey(email)),
        COUNTER_TTL_SECONDS,
      );
    } catch {
      // No counter this time; the per-IP limiter still applies.
    }
  }
};

/** A login that proved the password clears the counter. */
export const clearAccountFailures = async (email: unknown) => {
  if (typeof email !== "string" || !email.trim()) return;
  try {
    const key = accountKey(email);
    await redis.del(countKey(key), delayKey(key));
  } catch {
    // Nothing to clear if Redis is unreachable.
  }
};

/**
 * Refuses while this account is inside its delay window, before the password is
 * looked at, and answers the same way for accounts that do not exist.
 */
export const accountAttemptGate = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  if (typeof email !== "string" || !email.trim()) return next();
  try {
    const ttl = await redis.ttl(delayKey(accountKey(email)));
    if (ttl > 0) {
      res.setHeader("Retry-After", String(ttl));
      return res.status(429).json({
        status: "error",
        message:
          "Too many failed attempts for this account. Please wait before trying again.",
        code: "rate_limited",
      });
    }
  } catch {
    // Fall through to the per-IP limiter and the password check.
  }
  return next();
};
